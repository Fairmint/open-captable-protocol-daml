import { buildLocalnetClientConfig } from '@fairmint/canton-dev-tools/testing';
import { Canton, type LedgerJsonApiClient } from '@fairmint/canton-node-sdk';
import { readFileSync } from 'fs';
import path from 'path';

import {
  WRITING_STAGES,
  messageOf,
  refOf,
  withoutIndices,
  writeUpdates,
  type Difference,
  type Findings,
  type ObjectRef,
  type WriteOutcome,
} from './book';
import type { RegisterIndex, ReplicationItem, Sdk, UpdateOperation, WriterSession } from './sdk';

const DARS = ['OpenCapTableApi.dar', 'OpenCapTable.dar'];
const BATCH_ID = 'replay';

/** An issuer record any contract version takes, for a book whose own is refused or missing. */
const STAND_IN_ISSUER = {
  object_type: 'ISSUER',
  id: 'replay-stand-in-issuer',
  legal_name: 'Replay stand-in',
  formation_date: '2000-01-01',
  country_of_formation: 'US',
  tax_ids: [],
};

export interface ReplayLedger {
  sdk: Sdk;
  ledger: LedgerJsonApiClient;
  ocp: InstanceType<Sdk['OcpClient']>;
  userId: string;
  allocateParty: (hint: string) => Promise<string>;
  /** Runs one task after another: each authorization consumes the one factory */
  inTurn: <T>(task: () => Promise<T>) => Promise<T>;
}

/**
 * The ledger as the shared-secret user of the FAIRMINT_TEST_* variables, by default LocalNet's app-provider, with the
 * two DARs `npm run codegen` staged and a factory of its own.
 */
export async function connect(sdk: Sdk): Promise<ReplayLedger> {
  process.env['FAIRMINT_TEST_SHARED_SECRET'] ??= 'unsafe';
  const userId = process.env['FAIRMINT_TEST_USER_ID'] ?? 'ledger-api-user';
  const { ledger } = new Canton({ ...buildLocalnetClientConfig(), userId });
  for (const dar of DARS) await ledger.uploadDar({ darFile: readFileSync(path.resolve('published-dars', dar)) });

  const run = Date.now().toString(36);
  const allocateParty = async (hint: string): Promise<string> => {
    const { partyDetails } = await ledger.allocateParty({
      partyIdHint: `replay-${run}-${hint}`,
      identityProviderId: '',
      synchronizerId: '',
      userId,
    });
    return partyDetails.party;
  };
  const systemOperator = await allocateParty('operator');
  ledger.setPartyId(systemOperator);
  const ocp = new sdk.OcpClient({ ledger, factory: { factoryId: `replay-${run}`, systemOperator } });
  await ocp.OpenCapTable.setup.createFactory();
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = async <T>(task: () => Promise<T>): Promise<T> => {
    const turn = last.then(task, task);
    last = turn;
    return turn;
  };
  return { sdk, ledger, ocp, userId, allocateParty, inTurn };
}

/** Canton's error categories for a fault of the command. Others are a busy ledger, a timeout or a missing right. */
const COMMAND_CATEGORIES: unknown[] = [8, 9, 10, 11, 12];

/** The same as gRPC codes: all that the SDK passes on of a rejection it learned of from the command's completion. */
const COMMAND_STATUS_CODES: unknown[] = [3, 5, 6, 9, 11];

/** The answer of an HTTP server to a request over its size limit, which never reaches Canton. */
const PAYLOAD_TOO_LARGE = 413;

/**
 * The ledger's own words for a rejection, which the message of the error only quotes in part. Null if there are none,
 * as when the connection was lost. Rethrows a rejection that says nothing about the command.
 */
function rejectionOf(error: unknown): WriteOutcome {
  let link = error as { context?: Record<string, unknown>; cause?: unknown } | undefined;
  while (link !== undefined) {
    const { code, cause, errorCategory, status, statusCode } = link.context ?? {};
    if (statusCode !== undefined || status === PAYLOAD_TOO_LARGE) {
      if (statusCode !== undefined && !COMMAND_STATUS_CODES.includes(statusCode)) throw error;
      return { stage: 'contract', rule: `ledger error ${String(statusCode ?? status)}`, message: messageOf(error) };
    }
    if (typeof cause === 'string') {
      if (!COMMAND_CATEGORIES.includes(errorCategory)) throw error;
      const refusal = /User failure: \S+ \(error category \d+\): ([\s\S]*)$/.exec(cause);
      if (refusal) return { stage: 'contract', rule: null, message: refusal[1] };
      return { stage: 'contract', rule: `ledger error ${String(code)}`, message: cause };
    }
    link = link.cause as typeof link;
  }
  return null;
}

/** What a failed write says about its operations. Rethrows a failure that says nothing about them. */
export function outcomeOf(error: unknown): NonNullable<WriteOutcome> {
  const { name, code, classification, fieldPath } = error as Record<string, unknown>;
  if (name === 'OcpContractError' && classification === 'definite_rejection') {
    const outcome = rejectionOf(error);
    if (outcome !== null) return outcome;
  }
  if (name === 'OcpValidationError') {
    return { stage: 'sdk', rule: String(code), field: withoutIndices(String(fieldPath)), message: messageOf(error) };
  }
  throw error;
}

/** A user holds at most 1000 rights, fewer than a database has parties. */
async function revokeRights({ ledger, userId }: ReplayLedger, parties: readonly string[]): Promise<void> {
  await ledger.revokeUserRights({
    userId,
    rights: parties.map((party) => ({ kind: { CanActAs: { value: { party } } } })),
  });
}

/** Whether the ledger still allocates a party, as it must for every book. */
export async function isLedgerWorking(context: ReplayLedger, partyHint: string): Promise<boolean> {
  let party: string;
  try {
    party = await context.allocateParty(partyHint);
  } catch {
    return false;
  }
  // The right to act as one more party does no harm if it stays
  await revokeRights(context, [party]).catch(() => undefined);
  return true;
}

/**
 * Create the book's cap table, write its objects in one batch past every refusal, and compare it with its source. Adds
 * what it finds to the findings.
 */
export async function replayBook(
  context: ReplayLedger,
  name: string,
  source: readonly unknown[],
  findings: Findings
): Promise<void> {
  const parties: string[] = [];
  const allocate = async (role: string): Promise<string> => {
    const party = await context.allocateParty(`${name}-${role}`);
    parties.push(party);
    return party;
  };
  try {
    const issuer = await allocate('issuer');
    const transferAgent = await allocate('ta');
    await replayBookAs(context, { issuer, transferAgent }, source, findings);
  } catch (error) {
    // What stopped the book is the error to report, also when the ledger is gone
    await revokeRights(context, parties).catch(() => undefined);
    throw error;
  }
  await revokeRights(context, parties);
}

async function replayBookAs(
  context: ReplayLedger,
  { issuer, transferAgent }: { issuer: string; transferAgent: string },
  source: readonly unknown[],
  findings: Findings
): Promise<void> {
  const { sdk, ledger, ocp, userId } = context;
  const { setup, register } = ocp.OpenCapTable;
  const plan = sdk.register.planBook(source);
  for (const { objectType, objectId, reason } of plan.unplanned) {
    findings.refusals.push({
      stage: 'sdk',
      rule: 'not_planned',
      message: reason,
      objects: [{ objectType: objectType ?? '', objectId: objectId ?? '' }],
    });
  }
  const unwritten = plan.unplanned.map(({ position }) => source[position]);

  const { capTableId, authorizationContractId } = await context.inTurn(async () =>
    setup.authorizeIssuer({ issuer, transferAgent })
  );
  const { authorization } = await setup.acceptAuthorization({
    authorizationContractId,
    transferAgent,
    expected: { issuer, capTableId },
  });
  const create = async (issuerData: unknown): Promise<void> => {
    const { command, disclosedContracts, actAs } = setup.buildCreateCapTable({
      authorization,
      transferAgent,
      issuerData,
    });
    await ledger.submitAndWaitForTransaction({ commands: [command], disclosedContracts, actAs });
  };
  try {
    await create(plan.issuer ?? STAND_IN_ISSUER);
  } catch (error) {
    if (plan.issuer === null) throw error;
    // The setup call is no writer's, so its rejection is not classified. Without the ledger's words it is no refusal
    const outcome = (error as Error).name === 'OcpValidationError' ? outcomeOf(error) : rejectionOf(error);
    if (outcome === null) throw error;
    await create(STAND_IN_ISSUER);
    findings.refusals.push({ ...outcome, objects: [refOf(plan.issuer)] });
    unwritten.push(plan.issuer);
  }

  const [index] = (await register.read({ readAs: transferAgent, capTableId })).books;
  const writer = register.writer({ index, userId });
  const write =
    (session: WriterSession) =>
    async (operations: readonly UpdateOperation[]): Promise<WriteOutcome> => {
      try {
        await session.submit({
          // Inputs the book does not hold are left out rather than refused here, so that the contract gives its verdict
          build: (current) =>
            sdk.buildUpdateCommand(
              {
                capTableContractId: current.anchor?.contractId ?? '',
                transferAgent,
                batchId: BATCH_ID,
                inputs: sdk.register.resolveUpdateInputs(current, operations).inputs,
              },
              operations
            ),
          decode: () => undefined,
        });
        return null;
      } catch (error) {
        return outcomeOf(error);
      }
    };
  if (plan.updates.length > 0) {
    await writer.session(async (session) => {
      await session.beginBatch(BATCH_ID);
      await writeUpdates(plan.updates, write(session), findings, unwritten);
      await session.endBatch(BATCH_ID);
    });
  }

  const [readBack] = (await register.read({ readAs: transferAgent, capTableId })).books;
  findings.differences.push(...compare(sdk, source, readBack, findings));
}

function compare(
  sdk: Sdk,
  source: readonly unknown[],
  readBack: RegisterIndex,
  { refusals, dependants }: Findings
): Difference[] {
  const { normalizeObjectType, buildCantonOcfDataMap, buildOcfManifest, computeReplicationDiff } = sdk.replication;
  const keyOf = ({ objectType, objectId }: ObjectRef): string => `${normalizeObjectType(objectType)}:${objectId}`;
  const unwritten = new Set(
    [...refusals, ...dependants].flatMap((found) =>
      'stage' in found && !WRITING_STAGES.includes(found.stage) ? [] : found.objects.map(keyOf)
    )
  );
  const expected = source
    .filter((data) => !unwritten.has(keyOf(refOf(data))))
    .map((data) => ({
      entityType: sdk.mapOcfObjectTypeToEntityType(normalizeObjectType(refOf(data).objectType)) ?? '',
      data,
    }));
  const { creates, edits, deletes } = computeReplicationDiff(expected, readBack.toRecordIndex(), {
    cantonOcfData: buildCantonOcfDataMap(buildOcfManifest(readBack)),
  });
  const list = (kind: Difference['kind'], found: readonly ReplicationItem[]): Difference[] =>
    found.map(({ entityType, id, differences = [] }) => ({ kind, entityType, objectId: id, differences }));
  return [
    ...list('missing', creates),
    ...list('changed', edits),
    ...list('extra', deletes).filter(({ objectId }) => objectId !== STAND_IN_ISSUER.id),
  ];
}
