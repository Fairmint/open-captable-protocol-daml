import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { parse } from 'yaml';

import {
  findBookRefusals,
  findDroppedReferences,
  findMappingRefusals,
  findSchemaRefusals,
  writeUpdates,
  type Findings,
  type Refusal,
  type WriteOutcome,
} from './localnet-replay/book';
import { outcomeOf, replayBook, type ReplayLedger } from './localnet-replay/ledger';
import {
  buildPublicReport,
  messagesIn,
  publicPath,
  readContractMessages,
  readFieldNames,
  renderPublicReport,
  ruleOf,
  type BookResult,
  type PublicReport,
  type ReportContext,
} from './localnet-replay/report';
import type { Sdk, UpdateOperation } from './localnet-replay/sdk';
import {
  buildPoolConfig,
  groupByPortal,
  readBooks,
  readSnapshot,
  resolveDatabaseUrl,
  type SourceBook,
} from './localnet-replay/source';
import { describeSource, parseReplayOptions, replay, replayAll, run } from './replay-ocf-database-on-localnet';

const contractMessages = readContractMessages();
const fieldNames = readFieldNames();

function bookOf(name: string, objects: number): SourceBook {
  return { name, objects: Array.from({ length: objects }, () => ({ data: {} })) };
}

function resultOf({ name, objects }: SourceBook, found: Partial<BookResult> = {}): BookResult {
  const nothing = { refusals: [], dependants: [], differences: [], warnings: [] };
  return { portal: name, objects: objects.length, durationMs: 1, ...nothing, ...found };
}

function contextOf(books: readonly SourceBook[], context: Partial<ReportContext> = {}): ReportContext {
  return {
    source: 'files',
    startedAt: new Date(),
    messages: contractMessages,
    fields: fieldNames,
    isObjectType: () => true,
    books,
    ...context,
  };
}

function create(id: string, fields: Record<string, unknown> = {}): UpdateOperation {
  return { kind: 'create', data: { object_type: 'STOCK_CLASS', id, ...fields } };
}

function idsOf(operations: readonly UpdateOperation[]): string[] {
  return operations.flatMap((operation) => {
    const { id } = (operation['data'] ?? {}) as { id?: string };
    return id === undefined ? [] : [id];
  });
}

/** A ledger that refuses an update for its first operation that is bad or names an object that is not written. */
function ledgerRefusing(bad: readonly string[]) {
  const written: string[] = [];
  const calls: string[][] = [];
  const write = async (operations: readonly UpdateOperation[]): Promise<WriteOutcome> => {
    const ids = idsOf(operations);
    calls.push(ids);
    for (const operation of operations) {
      const { id, needs } = (operation['data'] ?? {}) as { id?: string; needs?: string };
      const refuse = (message: string): WriteOutcome => ({ stage: 'contract', rule: null, message });
      if (id !== undefined && bad.includes(id)) return refuse(`${id} is bad`);
      if (needs !== undefined && ![...written, ...ids].includes(needs)) return refuse(`Object not found: ${needs}`);
    }
    written.push(...ids);
    return Promise.resolve(null);
  };
  return { write, written, calls };
}

async function refusedOf(
  updates: UpdateOperation[][],
  write: (operations: readonly UpdateOperation[]) => Promise<WriteOutcome>,
  unwritten: unknown[] = []
) {
  const found: Pick<Findings, 'refusals' | 'dependants'> = { refusals: [], dependants: [] };
  await writeUpdates(updates, write, found, unwritten);
  return found;
}

void test('finds every refused object of an update and writes all others in order', async () => {
  const { write, written } = ledgerRefusing(['b', 'e']);
  const { refusals, dependants } = await refusedOf(
    [['a', 'b', 'c', 'd', 'e'].map((id) => create(id)), [create('f')]],
    write
  );
  assert.deepEqual(written, ['a', 'c', 'd', 'f']);
  assert.deepEqual(
    refusals.map(({ objects, message }) => [objects[0]?.objectId, message]),
    [
      ['b', 'b is bad'],
      ['e', 'e is bad'],
    ]
  );
  assert.deepEqual(dependants, []);
});

void test('tells the dependants of a refused object, and theirs, from objects refused on their own', async () => {
  const { write, written } = ledgerRefusing(['class']);
  const { refusals, dependants } = await refusedOf(
    [
      [create('class'), create('plan', { needs: 'class' }), create('other')],
      [create('grant', { needs: 'plan' }), create('dangling', { needs: 'nowhere' })],
    ],
    write
  );
  assert.deepEqual(written, ['other']);
  assert.deepEqual(
    refusals.map(({ objects }) => objects[0]?.objectId),
    ['class', 'dangling']
  );
  assert.deepEqual(
    dependants.map(({ objects, dependsOn }) => [objects[0]?.objectId, dependsOn.objectId]),
    [
      ['plan', 'class'],
      ['grant', 'plan'],
    ]
  );
});

void test('counts an object as a dependant of one that was never planned', async () => {
  const { write } = ledgerRefusing([]);
  const unplanned = { object_type: 'STOCK_CLASS', id: 'unplanned' };
  const { refusals, dependants } = await refusedOf([[create('plan', { needs: 'unplanned' })]], write, [unplanned]);
  assert.equal(refusals.length, 0);
  assert.equal(dependants.length, 1);
});

void test('counts a refusal as its own if it quotes only the object itself or a longer ID', async () => {
  const refuse = (message: string) => async () => Promise.resolve({ stage: 'contract' as const, rule: null, message });
  const ownRefusals = async (operation: UpdateOperation, message: string, refused: object) =>
    (await refusedOf([[operation]], refuse(message), [refused])).refusals.length;

  const plan = create('plan', { needs: ['class_1', 'class_12'] });
  assert.equal(await ownRefusals(plan, 'Stock plan plan stock class not found: class_12', { id: 'class_1' }), 1);
  assert.equal(await ownRefusals(plan, 'Stock plan plan stock class not found: class_1', { id: 'class_1' }), 0);

  assert.equal(await ownRefusals(create('twice'), 'Stock class twice is bad', { id: 'twice' }), 1);
  const security = { object_type: 'TX_STOCK_ISSUANCE', id: 'second', security_id: 'twice' };
  const issuance = { kind: 'record', data: security };
  assert.equal(await ownRefusals(issuance, 'Security twice is bad', { id: 'first', security_id: 'twice' }), 1);
});

void test('never takes a frozen class apart', async () => {
  const { write, calls } = ledgerRefusing(['bad']);
  const { refusals } = await refusedOf([[{ kind: 'freezeClass' }, create('split'), create('bad')]], write);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    refusals[0]?.objects.map(({ objectId }) => objectId),
    ['split', 'bad']
  );
});

void test('takes a rejection for a refusal, with the words of the contract, and nothing else', () => {
  const cause = Object.assign(new Error('cut short...'), {
    context: {
      code: 'DAML_FAILURE',
      errorCategory: 9,
      cause:
        'Interpretation error: Error: User failure: UNHANDLED_EXCEPTION/DA.Exception.GeneralError:GeneralError (error category 9): Stock plan p1 stock class not found: c1',
    },
  });
  const rejected = Object.assign(new Error('CapTable_Update was rejected'), {
    cause,
    name: 'OcpContractError',
    classification: 'definite_rejection',
  });
  assert.deepEqual(outcomeOf(rejected), {
    stage: 'contract',
    rule: null,
    message: 'Stock plan p1 stock class not found: c1',
  });
  // Each as the SDK gives it: an answer of the ledger, the status of a completion, an answer of the HTTP server
  const rejectedWith = (context: object) =>
    Object.assign(new Error('rejected'), { name: 'OcpContractError', classification: 'definite_rejection', context });
  for (const [context, rule] of [
    [{ code: 'MALFORMED_REQUEST', cause: 'Malformed request', errorCategory: 8 }, 'ledger error MALFORMED_REQUEST'],
    [{ commandId: 'c', statusCode: 3 }, 'ledger error 3'],
    [{ commandId: 'c', status: 413 }, 'ledger error 413'],
  ] as const) {
    assert.equal(outcomeOf(rejectedWith(context)).rule, rule);
  }
  for (const context of [
    { code: 'LOCAL_VERDICT_LOCKED_CONTRACTS', cause: 'locked', errorCategory: 2 },
    { code: 'NA', cause: 'A security-sensitive error has been received', errorCategory: -1 },
    { commandId: 'c', statusCode: 10 },
    { commandId: 'c', status: 404 },
  ]) {
    const error = rejectedWith(context);
    assert.throws(() => outcomeOf(error), error);
  }

  const invalid = { name: 'OcpValidationError', code: 'INVALID_FORMAT', fieldPath: 'vestings.12.amount' };
  const { rule, field } = outcomeOf(Object.assign(new Error('bad'), invalid));
  assert.deepEqual([field, rule], ['vestings[].amount', 'INVALID_FORMAT']);

  const unknown = Object.assign(new Error('no answer'), { name: 'OcpContractError', classification: 'unknown' });
  assert.throws(() => outcomeOf(unknown), unknown);
});

interface FakeLedger {
  /** Why the first cap table creation fails */
  creation?: Error;
  revocation?: Error;
  /** Why the party with this in its name cannot be allocated */
  allocation?: [hint: string, error: Error];
  updates?: UpdateOperation[][];
  /** What a cap table is read as; without it, the reading fails */
  book?: object;
  submit?: () => Promise<unknown>;
}

function fakeLedger({ creation, revocation, allocation, updates = [], book, submit }: FakeLedger) {
  const calls: string[] = [];
  let creations = 0;
  const context = {
    sdk: {
      register: {
        planBook: () => ({ issuer: { object_type: 'ISSUER', id: 'i1' }, updates, unplanned: [] }),
        resolveUpdateInputs: () => ({}),
      },
      buildUpdateCommand: () => ({}),
      validateOcfBook: () => ({ violations: [] }),
      mapOcfObjectTypeToEntityType: () => null,
      replication: {
        getOcfSchema: () => ({
          safeParse: (data: { odd?: boolean }) => {
            if (data.odd) throw new RangeError('Maximum call stack size exceeded');
            return { success: true };
          },
        }),
        normalizeObjectType: (type: string) => type,
        buildOcfManifest: () => ({}),
        buildCantonOcfDataMap: () => ({}),
        computeReplicationDiff: () => ({ creates: [], edits: [], deletes: [] }),
      },
    },
    userId: 'user',
    allocateParty: async (hint: string) => {
      calls.push(`allocate ${hint}`);
      return allocation && hint.includes(allocation[0]) ? Promise.reject(allocation[1]) : Promise.resolve(hint);
    },
    inTurn: async <T>(task: () => Promise<T>) => task(),
    ledger: {
      submitAndWaitForTransaction: async () => {
        calls.push('create');
        creations += 1;
        return creation && creations === 1 ? Promise.reject(creation) : Promise.resolve({});
      },
      revokeUserRights: async ({ rights }: { rights: unknown[] }) => {
        calls.push(`revoke ${rights.length}`);
        return revocation ? Promise.reject(revocation) : Promise.resolve({});
      },
    },
    ocp: {
      OpenCapTable: {
        setup: {
          authorizeIssuer: async () => Promise.resolve({ capTableId: 'c', authorizationContractId: 'a' }),
          acceptAuthorization: async () => Promise.resolve({ authorization: {} }),
          buildCreateCapTable: () => ({ command: {}, disclosedContracts: [], actAs: [] }),
        },
        register: {
          read: async () =>
            book ? Promise.resolve({ books: [book] }) : Promise.reject(new Error('read after the creation')),
          writer: () => ({
            session: async (procedure: (session: unknown) => Promise<unknown>) =>
              procedure({ beginBatch: async () => Promise.resolve(), endBatch: async () => Promise.resolve(), submit }),
          }),
        },
      },
    },
  };
  return { ledger: context as unknown as ReplayLedger, calls };
}

const allocations = ['allocate b-issuer', 'allocate b-ta'];

void test('takes only an answer of the ledger for a refusal of the issuer', async () => {
  const timeout = Object.assign(new Error('Request timed out'), { name: 'NetworkError' });
  const busy = Object.assign(new Error('busy'), { context: { code: 'TIMED_OUT', cause: 'late', errorCategory: 3 } });
  for (const error of [timeout, busy]) {
    const { ledger, calls } = fakeLedger({ creation: error });
    const found = resultOf(bookOf('book', 1));
    await assert.rejects(replayBook(ledger, 'b', [], found), error);
    assert.deepEqual(found.refusals, []);
    assert.deepEqual(calls, [...allocations, 'create', 'revoke 2']);
  }

  const cause = 'User failure: X:Y (error category 9): Issuer legal name is empty';
  const refused = Object.assign(new Error('refused'), { context: { code: 'DAML_FAILURE', cause, errorCategory: 9 } });
  const { ledger, calls } = fakeLedger({ creation: refused });
  const found = resultOf(bookOf('book', 1));
  await assert.rejects(replayBook(ledger, 'b', [], found), /read after the creation/);
  assert.deepEqual(found.refusals, [
    {
      stage: 'contract',
      rule: null,
      message: 'Issuer legal name is empty',
      objects: [{ objectType: 'ISSUER', objectId: 'i1' }],
    },
  ]);
  assert.deepEqual(calls, [...allocations, 'create', 'create', 'revoke 2']);
});

void test('reports what stopped a book, not that its rights could not be revoked', async () => {
  const lost = new Error('connection lost');
  const { ledger, calls } = fakeLedger({ creation: lost, revocation: new Error('no rights') });
  await assert.rejects(replayBook(ledger, 'b', [], resultOf(bookOf('book', 1))), lost);
  assert.deepEqual(calls, [...allocations, 'create', 'revoke 2']);
});

void test('gives back the rights on the first party if the second cannot be allocated', async () => {
  const lost = new Error('connection lost');
  const { ledger, calls } = fakeLedger({ allocation: ['-ta', lost] });
  await assert.rejects(replayBook(ledger, 'b', [], resultOf(bookOf('book', 1))), lost);
  assert.deepEqual(calls, [...allocations, 'revoke 1']);
});

void test('counts an object that names a refused issuer as its dependant', async () => {
  const rejection = (message: string) => ({
    context: { code: 'DAML_FAILURE', cause: `User failure: X:Y (error category 9): ${message}`, errorCategory: 9 },
  });
  const update = { name: 'OcpContractError', classification: 'definite_rejection' };
  const notFound = Object.assign(new Error('refused'), update, rejection('Adjustment issuer not found: i1'));
  const { ledger } = fakeLedger({
    creation: Object.assign(new Error('refused'), rejection('Issuer legal name is empty')),
    updates: [[{ kind: 'record', data: { object_type: 'ADJUSTMENT', id: 'a1', issuer_id: 'i1' } }]],
    book: { anchor: null, toRecordIndex: () => ({}) },
    submit: async () => Promise.reject(notFound),
  });
  const found = resultOf(bookOf('book', 2));
  await replayBook(ledger, 'b', [], found);
  assert.deepEqual(
    [found.refusals, found.dependants].map((list) => list.map(({ objects }) => objects[0]?.objectId)),
    [['i1'], ['a1']]
  );
});

/** Books that the checks before the ledger cannot take, and one they can after each five. */
function oddBooks(groups: number): SourceBook[] {
  return Array.from({ length: groups * 6 }, (_, place) => ({
    name: `book ${place}`,
    objects: [{ data: place % 6 === 5 ? {} : { odd: true } }],
  }));
}

void test('goes on after any number of books that fail for their own reason, and stops when the ledger is gone', async () => {
  const book = { toRecordIndex: () => ({}) };
  const replayed = async (books: SourceBook[], fake: FakeLedger): Promise<BookResult[]> => {
    const { ledger } = fakeLedger({ book, ...fake });
    return replayAll(books, ledger.sdk, 1, undefined, async () => Promise.resolve(ledger));
  };
  const books = oddBooks(2);
  const all = await replayed(books, {});
  assert.equal(all.length, 12);
  assert.equal(all.filter(({ error }) => error === undefined).length, 2);

  const gone = await replayed(books, { allocation: ['', new Error('connection lost')] });
  assert.equal(gone.length, 5);
  const report = buildPublicReport(gone, contextOf(books));
  assert.deepEqual([report.status, report.stoppedEarly], ['incomplete', 'ledger gone']);

  // Rights that cannot be given back, which leave no book replayed, do not mean that no party can be allocated
  assert.equal((await replayed(books, { revocation: new Error('no rights') })).length, 12);
});

void test('keeps a report up to date that a run which is cut off leaves behind', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'replay-'));
  const options = { ...parseReplayOptions(['--books', directory]), reportDir: directory, concurrency: 1 };
  const reportOf = () => JSON.parse(readFileSync(path.join(directory, 'summary.json'), 'utf8')) as PublicReport;
  try {
    writeFileSync(path.join(directory, 'a.json'), '[{}]');
    writeFileSync(path.join(directory, 'b.json'), '[{}, {}]');
    const { ledger } = fakeLedger({ book: { toRecordIndex: () => ({}) } });
    const lost = new Error('no ledger');
    await assert.rejects(
      run(options, ledger.sdk, async () => Promise.reject(lost)),
      lost
    );
    assert.deepEqual([reportOf().status, reportOf().coverage.notReached.portals], ['incomplete', 2]);
    assert.match(readFileSync(path.join(directory, 'summary.md'), 'utf8'), /INCOMPLETE[\s\S]*the run was cut off/);

    const seen: unknown[] = [];
    const { planBook } = ledger.sdk.register;
    ledger.sdk.register.planBook = (source) => {
      const { status, coverage } = reportOf();
      seen.push([status, coverage.replayed.objects, coverage.unfinished.objects, coverage.notReached.objects]);
      return planBook(source);
    };
    rmSync(path.join(directory, 'summary.json'));
    assert.equal(await run(options, ledger.sdk, async () => Promise.resolve(ledger)), true);
    assert.deepEqual(seen, [
      ['incomplete', 0, 1, 2],
      ['incomplete', 1, 2, 0],
    ]);
    assert.deepEqual([reportOf().status, reportOf().stoppedEarly], ['passed', false]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

void test('names the rule of a contract message and none of its data', () => {
  assert.equal(
    ruleOf('Stock plan 11111111-1111-4111-8111-111111111111 stock class not found: Zebulon-1', contractMessages),
    'Stock plan … stock class not found: …'
  );
  assert.equal(ruleOf('ID already used: Zebulon', contractMessages), 'ID already used: …');
  // IDs made of the contracts' own words
  assert.equal(
    ruleOf('Stock plan Stock plan stock class not found: stock class', contractMessages),
    'Stock plan … stock class not found: …'
  );
  assert.equal(ruleOf('security hold is stopped', contractMessages), 'security … is stopped');
  const typed = messagesIn('abort ("split " <> id <> " is a " <> show actual <> ", not one of " <> show types)');
  assert.equal(
    ruleOf('split stock class is a OcfObjectTypeStockPlan, not one of [Zebulon]', typed),
    'split … is a …, not one of …'
  );
  for (const other of ['Zebulon Quux 12,500.00', 'Zebulon is stopped', '']) {
    assert.equal(ruleOf(other, contractMessages), 'a message that is not one of the contracts');
  }
});

void test('reads the messages of the contracts off their source', () => {
  const source = `
    -- a "comment" and
    when bad (abort ("split " <> id <> " floors " <> show (f x)
      <> " to zero"))
    pure (label <> " not found: " <> id)
    x = "Stock plan"
    y = "Plan " <> id <> " class"
    z = "late " <> d

next what = what <> " is early"`;
  assert.deepEqual(
    messagesIn(source).map((parts) => parts.join('…')),
    [
      'split … floors … to zero',
      '… not found: …',
      'Stock plan',
      'Plan … class',
      'late …',
      '… is early',
      'split … floors … to zero not found: …',
      'Stock plan not found: …',
      'Plan … class not found: …',
      'late … not found: …',
      '… is early not found: …',
    ]
  );
});

void test('shows a field path without the names that are not those of a field', () => {
  for (const known of ['vestings[].amount', 'conversion_triggers[].conversion_right.type', 'length', '/']) {
    assert.equal(publicPath(known, fieldNames), known);
  }
  assert.equal(publicPath('ratio.Zebulon Corp|\n12500[].numerator', fieldNames), 'ratio.…[].numerator');
});

void test('publishes no portal, object, name or value', () => {
  const secret = 'Zebulon';
  const result: BookResult = {
    portal: `${secret}-portal`,
    objects: 1,
    durationMs: 1,
    refusals: [
      {
        stage: 'contract',
        rule: null,
        message: `Stock plan ${secret} stock class not found: ${secret}`,
        objects: [{ objectType: 'STOCK_PLAN', objectId: secret }],
      },
      {
        stage: 'schema',
        rule: 'invalid_type',
        field: '/',
        message: secret,
        objects: [{ objectType: secret, objectId: secret }],
      },
      { stage: 'sdk', rule: 'INVALID_FORMAT', field: `ratio.${secret}`, message: secret, objects: [] },
    ],
    dependants: [
      {
        objects: [{ objectType: 'STOCK_PLAN', objectId: secret }],
        dependsOn: { objectType: 'STOCK_CLASS', objectId: secret },
        message: secret,
      },
    ],
    differences: [
      {
        kind: 'changed',
        entityType: 'stockPlan',
        objectId: secret,
        differences: [`tax_ids[0].country: "${secret}" !== "b"`, `${secret}_Corp: one side is empty/undefined`],
      },
    ],
    warnings: [
      { rule: 'vestings_rounding', objects: [{ objectType: secret, objectId: secret }] },
      { rule: 'all-zero UUID dropped', field: secret, objects: [] },
    ],
    error: secret,
  };
  const report = buildPublicReport(
    [result, { ...result, portal: 'other' }],
    contextOf([bookOf(result.portal, 1), bookOf('other', 1)], { isObjectType: (type) => type === 'STOCK_PLAN' })
  );
  const published = JSON.stringify(report) + renderPublicReport(report);
  assert.doesNotMatch(published, /Zebulon/);
  assert.deepEqual(report.findings, [
    {
      stage: 'contract',
      objectType: 'STOCK_PLAN',
      rule: 'Stock plan … stock class not found: …',
      objects: 2,
      violations: 2,
      portals: 2,
    },
    {
      stage: 'read back',
      objectType: 'stockPlan',
      rule: 'changed tax_ids[].country …',
      objects: 2,
      violations: 2,
      portals: 2,
    },
    { stage: 'schema', objectType: '-', rule: '/: invalid_type', objects: 2, violations: 2, portals: 2 },
    { stage: 'sdk', objectType: '-', rule: 'ratio.…: INVALID_FORMAT', objects: 0, violations: 2, portals: 2 },
  ]);
  assert.deepEqual(report.warnings, [
    { objectType: '-', rule: 'vestings_rounding', objects: 2, violations: 2, portals: 2 },
    { objectType: '-', rule: '…: all-zero UUID dropped', objects: 0, violations: 2, portals: 2 },
  ]);
});

void test('counts the objects a rule concerns once each, next to its violations', () => {
  const refs = (objectType: string, ...ids: string[]) => ids.map((objectId) => ({ objectType, objectId }));
  const violation = (rule: string, objects: Refusal['objects']): Refusal => ({
    stage: 'book',
    rule,
    message: '',
    objects,
  });
  const book = bookOf('a', 5);
  const refusals = [
    violation('one target of many', [...refs('CONVERTIBLE', 'c1', 'c2', 'c3'), ...refs('WARRANT', 'w1')]),
    violation('two faults in one', refs('STOCK', 's1')),
    violation('two faults in one', refs('STOCK', 's1')),
    violation('no id', []),
    { ...violation('not found', refs('STOCK', 's1')), stage: 'contract' as const },
  ];
  const dependsOn = { objectType: 'STOCK', objectId: 's1' };
  const dependants = [{ objects: refs('TRANSFER', 't1', 't2'), dependsOn, message: '' }];
  const warnings = [
    { rule: 'x: all-zero UUID dropped', objects: refs('STOCK', 's1') },
    { rule: 'x: all-zero UUID dropped', objects: refs('STOCK', 's2') },
  ];
  const report = buildPublicReport([resultOf(book, { refusals, dependants, warnings })], contextOf([book]));
  assert.deepEqual(
    report.findings.map((row) => [row.objectType, row.rule, row.objects, row.violations]),
    [
      ['CONVERTIBLE', 'one target of many', 3, 1],
      ['WARRANT', 'one target of many', 1, 1],
      ['STOCK', 'two faults in one', 1, 2],
      ['-', 'no id', 0, 1],
      ['STOCK', 'not found', 1, 1],
    ]
  );
  assert.deepEqual(report.notWritten, { refused: 1, dependants: 2 });
  assert.deepEqual(
    report.failedPortals.map(({ refused, dependants: left }) => [refused, left]),
    [[5, 2]]
  );
  const published = renderPublicReport(report);
  assert.match(published, /\| book \| CONVERTIBLE \| one target of many \| 3 \| 1 \| 1 \|/);
  assert.match(published, /refused 1 objects, .* 2 more were left out/);
  assert.match(published, /\| no id \| none named \| 1 \| 1 \|/);
  assert.match(published, /\| STOCK \| x: all-zero UUID dropped \| 2 \| 2 \| 1 \|/);
});

void test('says how much of the snapshot was replayed, and never passes or merely fails a part of it', () => {
  const [a, b, c] = [bookOf('a', 1), bookOf('b', 20), bookOf('c', 300)];
  const whole = buildPublicReport([resultOf(a), resultOf(b), resultOf(c)], contextOf([a, b, c]));
  assert.equal(whole.status, 'passed');
  assert.match(renderPublicReport(whole), /\*\*PASSED\*\*[\s\S]*Stopped early: no[\s\S]*end \| 3 \| 321 \|/);

  const stopped = buildPublicReport([resultOf(a), resultOf(b, { error: 'gone' })], contextOf([a, b, c]));
  assert.equal(stopped.status, 'incomplete');
  assert.deepEqual(stopped.coverage, {
    snapshot: { portals: 3, objects: 321 },
    replayed: { portals: 1, objects: 1 },
    unfinished: { portals: 1, objects: 20 },
    notReached: { portals: 1, objects: 300 },
  });
  assert.match(renderPublicReport(stopped), /\*\*INCOMPLETE\*\*[\s\S]*Stopped early: \*\*yes/);

  const unfinished = buildPublicReport([resultOf(a, { error: 'odd' }), resultOf(b)], contextOf([a, b]));
  assert.deepEqual([unfinished.status, unfinished.stoppedEarly], ['incomplete', false]);

  const refusals: Refusal[] = [{ stage: 'book', rule: 'r', message: '', objects: [] }];
  assert.equal(buildPublicReport([resultOf(a, { refusals })], contextOf([a])).status, 'failed');
});

void test('reports an empty snapshot as such, and needs no ledger for it', async () => {
  const report = buildPublicReport(await replayAll([], {} as Sdk, 1), contextOf([]));
  assert.deepEqual([report.status, report.stoppedEarly], ['empty', false]);
  assert.match(renderPublicReport(report), /\*\*EMPTY\*\*: the source has no OCF objects/);
});

void test('goes on with the other books after one that the checks before the ledger cannot take', async () => {
  const safeParse = (): never => {
    throw new RangeError('Maximum call stack size exceeded');
  };
  const sdk = { replication: { getOcfSchema: () => ({ safeParse }) } } as unknown as Sdk;
  const result = await replay(bookOf('a', 1), 'a', sdk, {} as Parameters<typeof replay>[3]);
  assert.equal(result.error, 'Maximum call stack size exceeded');
});

void test('says what the database view leaves out, or that it could not be counted', () => {
  const render = (syncOff?: ReportContext['syncOff']) =>
    renderPublicReport(buildPublicReport([], contextOf([], { syncOff })));
  assert.match(render({ portals: 2, objectsOfPortals: 30, objects: 4 }), /sync is off: 2 portals with 30 .* 4 objects/);
  assert.match(render(null), /sync is off: not counted/);
  assert.doesNotMatch(render(), /sync is off/);
});

void test('warns of each all-zero UUID the SDK drops, and of none it keeps or refuses', () => {
  const zero = '00000000-0000-0000-0000-000000000000';
  const replication = {
    normalizeOcfData: ({ plan_id: _, triggers, ...rest }: Record<string, unknown>) => {
      if (rest['bad'] === true) throw new Error('bad');
      return { ...rest, ...(triggers === undefined ? {} : { triggers: [{}, {}] }) };
    },
  } as unknown as Sdk['replication'];
  const data = {
    object_type: 'GRANT',
    id: 'g',
    plan_id: zero,
    holder_id: zero,
    triggers: [{ to: zero }, { to: zero }],
  };
  const objects = [{ data }, { data: { ...data, bad: true } }, { data: { id: 'h', plan_id: 'p' } }];
  const ref = { objectType: 'GRANT', objectId: 'g' };
  assert.deepEqual(findDroppedReferences(objects, replication), [
    { rule: 'all-zero UUID dropped', field: 'plan_id', objects: [ref] },
    { rule: 'all-zero UUID dropped', field: 'triggers[].to', objects: [ref] },
    { rule: 'all-zero UUID dropped', field: 'triggers[].to', objects: [ref] },
  ]);
});

void test('keeps every object a violation of the book validator names', () => {
  const violation = { subject: '', message: '', recordIds: ['a', 'b', 'elsewhere'] };
  const violations = [
    { ...violation, rule: 'wrong', severity: 'error' },
    { ...violation, rule: 'odd', severity: 'warning' },
  ];
  const objects = ['a', 'b', 'c'].map((id) => ({ data: { object_type: 'STOCK_CLASS', id } }));
  const found = findBookRefusals(objects, { validateOcfBook: () => ({ violations }) } as unknown as Sdk);
  const named = ['a', 'b'].map((objectId) => ({ objectType: 'STOCK_CLASS', objectId }));
  assert.deepEqual(found.refusals, [{ stage: 'book', rule: 'wrong', message: '', objects: named }]);
  assert.deepEqual(found.warnings, [{ rule: 'odd', objects: named }]);
});

void test('reports an object filed under another type, and every issue of the schema', () => {
  const sdk = {
    mapOcfObjectTypeToEntityType: (type: string) => (type === 'STOCK_CLASS' ? 'stockClass' : null),
    replication: {
      normalizeObjectType: (type: string) => type,
      mapCategorizedTypeToEntityType: (type: string) => (type === 'STOCK_CLASS' ? 'stockClass' : 'stockPlan'),
    },
  } as unknown as Sdk;
  const data = { object_type: 'STOCK_CLASS', id: 'a' };
  assert.equal(findMappingRefusals([{ data, category: { type: 'STOCK_CLASS', subtype: null } }], sdk).length, 0);
  assert.equal(findMappingRefusals([{ data, category: { type: 'OBJECT', subtype: 'PLAN' } }], sdk).length, 1);

  const issues = [
    { path: ['vestings', 0, 'amount'], code: 'invalid_type', message: 'one' },
    { path: ['vestings', 7, 'amount'], code: 'invalid_type', message: 'two' },
    { path: [], code: 'unrecognized_keys', message: 'three' },
  ];
  const replication = { getOcfSchema: () => ({ safeParse: () => ({ success: false, error: { issues } }) }) };
  const objects = [{ objectType: 'STOCK_CLASS', objectId: 'a' }];
  const message = 'vestings.0.amount: one; vestings.7.amount: two';
  assert.deepEqual(findSchemaRefusals([{ data }], replication as unknown as Sdk['replication']), [
    { stage: 'schema', rule: 'invalid_type', field: 'vestings[].amount', message, objects },
    { stage: 'schema', rule: 'unrecognized_keys', field: '/', message: '/: three', objects },
  ]);
});

void test('connects to the database only over verified TLS', () => {
  const config = buildPoolConfig('postgres://reader@db.example/ocf?sslmode=require', 'line\\nline');
  assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: 'line\nline' });
  assert.equal(config.connectionString, 'postgres://reader@db.example/ocf');
  assert.throws(() => buildPoolConfig('postgres://reader@db.example/ocf?sslmode=disable'), /TLS/);
  assert.throws(
    () => buildPoolConfig('postgres://reader:Zebulon#1@db.example/ocf'),
    (error) => !inspect(error).includes('Zebulon')
  );
  assert.throws(() => resolveDatabaseUrl('dev', { POSTGRES_DB_URL_MAINNET: 'postgres://db' }), /No dev database URL/);
});

/** A database client that answers each statement by the first of these parts it contains. */
function clientAnswering(answers: Record<string, unknown[] | Error>) {
  const statements: string[] = [];
  const query = async (statement: string): Promise<{ rows: unknown[] }> => {
    statements.push(statement);
    const answer = Object.entries(answers).find(([part]) => statement.includes(part))?.[1] ?? [];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ rows: answer });
  };
  return { client: { query } as unknown as Parameters<typeof readSnapshot>[0], statements };
}

void test('reads a snapshot and counts what its view leaves out, if the role may', async () => {
  const answers = {
    'SHOW transaction_read_only': [{ transaction_read_only: 'on' }],
    'FROM latest_ocf_objects': [{ portal_id: 'a', type: 'ISSUER', subtype: null, ocf_data: { id: '1' } }],
  };
  const syncOff = { portals: 1, objectsOfPortals: 2, objects: 3 };
  const counted = await readSnapshot(clientAnswering({ ...answers, 'FROM ocf_objects': [syncOff] }).client);
  assert.deepEqual([counted.books.length, counted.syncOff], [1, syncOff]);

  const denied = clientAnswering({ ...answers, 'FROM ocf_objects': new Error('permission denied') });
  const uncounted = await readSnapshot(denied.client);
  assert.deepEqual([uncounted.books.length, uncounted.syncOff], [1, null]);
  assert.equal(denied.statements.slice(-1)[0], 'ROLLBACK TO SAVEPOINT sync_off');

  const writable = clientAnswering({ 'SHOW transaction_read_only': [{ transaction_read_only: 'off' }] });
  await assert.rejects(readSnapshot(writable.client), /not read-only/);
});

void test('groups database rows by portal and reads a directory of books', () => {
  const row = { type: 'ISSUER', subtype: null, ocf_data: { id: '1' } };
  assert.deepEqual(
    groupByPortal([
      { portal_id: 'a', ...row },
      { portal_id: 'b', ...row },
      { portal_id: 'a', ...row },
    ]).map(({ name, objects }) => [name, objects.length]),
    [
      ['a', 2],
      ['b', 1],
    ]
  );

  const directory = mkdtempSync(path.join(tmpdir(), 'books-'));
  try {
    writeFileSync(path.join(directory, 'one.json'), '[{"id":"1"}]');
    writeFileSync(path.join(directory, 'README.md'), '');
    assert.deepEqual(readBooks(directory), [{ name: 'one', objects: [{ data: { id: '1' } }] }]);
    writeFileSync(path.join(directory, 'two.json'), '{}');
    assert.throws(() => readBooks(directory), /two\.json is not an array/);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

void test('takes only the options it knows', () => {
  assert.equal(parseReplayOptions([]).database, 'dev');
  assert.equal(parseReplayOptions(['--books', 'dir', '--concurrency', '2']).concurrency, 2);
  assert.throws(() => parseReplayOptions(['--database', 'staging']), /dev or production/);
  assert.throws(() => parseReplayOptions(['--portal-id', 'x']), /UUID/);
  assert.throws(() => parseReplayOptions(['--concurrency', '0']), /positive integer/);
  assert.throws(() => parseReplayOptions(['--portal', 'x']));
  const portal = '11111111-1111-4111-8111-111111111111';
  assert.equal(describeSource(parseReplayOptions([])), 'dev database (read-only snapshot)');
  assert.equal(
    describeSource(parseReplayOptions(['--portal-id', portal])),
    'only one portal of the dev database (read-only snapshot)'
  );
});

void test('installs no package of the workflow with its scripts', () => {
  const workflow = readFileSync('.github/workflows/replay-ocf-database.yml', 'utf8');
  const installs = workflow.split('\n').filter((line) => /\bnpm (install|i|ci)\b/.test(line));
  assert.ok(installs.length > 0);
  assert.deepEqual(
    installs.filter((line) => !line.trim().startsWith('#') && !line.includes('--ignore-scripts')),
    []
  );
  assert.match(workflow, /^ {6}npm_config_min_release_age: '[1-9]\d*'$/m);
});

void test('refuses a target without an SDK of its own at once if none is given', () => {
  const workflow = parse(readFileSync('.github/workflows/replay-ocf-database.yml', 'utf8')) as {
    jobs: { replay: { steps: Array<{ name: string; run?: string }> } };
  };
  const { steps } = workflow.jobs.replay;
  const place = steps.findIndex(({ name }) => name === 'Require an SDK to replay with');
  assert.ok(place !== -1 && place < steps.findIndex(({ run: script }) => script?.includes('npm ')));
  const directory = mkdtempSync(path.join(tmpdir(), 'target-'));
  const check = (packageJson: object, sdkRef: string): number | null => {
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify(packageJson));
    const env = { ...process.env, OCP_REPLAY_SDK_REF: sdkRef };
    return spawnSync('bash', ['-e', '-c', steps[place].run ?? ''], { cwd: directory, env }).status;
  };
  try {
    const v34 = { devDependencies: { '@open-captable-protocol/canton': '0.8.22' } };
    assert.deepEqual([check(v34, ''), check({}, 'a'.repeat(40)), check({}, '')], [0, 0, 1]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
