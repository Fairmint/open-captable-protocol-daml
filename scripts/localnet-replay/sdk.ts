import type { LedgerJsonApiClient } from '@fairmint/canton-node-sdk';

/**
 * The parts of `@open-captable-protocol/canton` the replay uses. The SDK depends on this repository's bindings, so it
 * is no dependency here: the version under test is installed next to them (see the README), and these types say what of
 * it must stay.
 */

type SubmitParams = Parameters<LedgerJsonApiClient['submitAndWaitForTransaction']>[0];

/** One operation of a `CapTable_Update`: its kind, with the records it writes among its fields. */
export interface UpdateOperation {
  kind: string;
  [field: string]: unknown;
}

export interface UnplannedObject {
  position: number;
  objectType: string | null;
  objectId: string | null;
  reason: string;
}

export interface BookViolation {
  rule: string;
  subject: string;
  severity: 'error' | 'warning';
  message: string;
  recordIds: readonly string[];
}

export interface RegisterIndex {
  anchor: { contractId: string } | null;
  toRecordIndex: () => unknown;
}

interface CapTableCommand {
  command: unknown;
  actAs: string[];
}

export interface WriterSession {
  beginBatch: (batchId: string) => Promise<unknown>;
  endBatch: (batchId: string) => Promise<unknown>;
  submit: (submission: { build: (index: RegisterIndex) => CapTableCommand; decode: () => void }) => Promise<unknown>;
}

interface RegisterWriter {
  index: RegisterIndex;
  session: <T>(procedure: (session: WriterSession) => Promise<T>) => Promise<T>;
}

interface OcpClient {
  OpenCapTable: {
    setup: {
      createFactory: () => Promise<unknown>;
      authorizeIssuer: (params: {
        issuer: string;
        transferAgent: string;
      }) => Promise<{ capTableId: string; authorizationContractId: string }>;
      acceptAuthorization: (params: {
        authorizationContractId: string;
        transferAgent: string;
        expected: { issuer: string; capTableId: string };
      }) => Promise<{ authorization: unknown }>;
      buildCreateCapTable: (params: {
        authorization: unknown;
        transferAgent: string;
        issuerData: unknown;
      }) => Pick<SubmitParams, 'actAs' | 'disclosedContracts'> & { command: SubmitParams['commands'][number] };
    };
    register: {
      read: (params: { readAs: string; capTableId: string }) => Promise<{ books: RegisterIndex[] }>;
      writer: (params: { index: RegisterIndex; userId: string }) => RegisterWriter;
    };
  };
}

export interface CantonSdk {
  OcpClient: new (options: {
    ledger: LedgerJsonApiClient;
    factory: { factoryId: string; systemOperator: string };
  }) => OcpClient;
  mapOcfObjectTypeToEntityType: (objectType: string) => string | null;
  validateOcfBook: (objects: readonly unknown[]) => { violations: readonly BookViolation[] };
  buildUpdateCommand: (
    params: { capTableContractId: string; transferAgent: string; batchId: string; inputs: unknown },
    operations: readonly UpdateOperation[]
  ) => CapTableCommand;
  register: {
    planBook: (objects: readonly unknown[]) => {
      issuer: unknown;
      updates: UpdateOperation[][];
      unplanned: UnplannedObject[];
    };
    resolveUpdateInputs: (index: RegisterIndex, operations: readonly UpdateOperation[]) => { inputs: unknown };
  };
}

export interface ReplicationItem {
  id: string;
  entityType: string;
  differences?: readonly string[];
}

export interface ReplicationSdk {
  getOcfSchema: (objectType: string) => {
    safeParse: (data: unknown) => {
      success: boolean;
      error?: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; code: string; message: string }> };
    };
  };
  normalizeObjectType: (objectType: string) => string;
  normalizeOcfData: (data: unknown) => unknown;
  mapCategorizedTypeToEntityType: (type: string, subtype: string | null) => string | null;
  buildOcfManifest: (index: RegisterIndex) => unknown;
  buildCantonOcfDataMap: (manifest: unknown) => unknown;
  computeReplicationDiff: (
    source: ReadonlyArray<{ entityType: string; data: unknown }>,
    recordIndex: unknown,
    options: { cantonOcfData: unknown }
  ) => { creates: ReplicationItem[]; edits: ReplicationItem[]; deletes: ReplicationItem[] };
}

export type Sdk = CantonSdk & { replication: ReplicationSdk };

const SDK_PACKAGE = '@open-captable-protocol/canton';

export function loadSdk(): Sdk {
  return { ...(require(SDK_PACKAGE) as CantonSdk), replication: require(`${SDK_PACKAGE}/replication`) };
}
