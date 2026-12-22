import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  findMappingRefusals,
  findSchemaRefusals,
  writeUpdates,
  type Findings,
  type WriteOutcome,
} from './localnet-replay/book';
import { outcomeOf } from './localnet-replay/ledger';
import {
  buildPublicReport,
  readContractWords,
  renderPublicReport,
  ruleOf,
  type BookResult,
} from './localnet-replay/report';
import type { Sdk, UpdateOperation } from './localnet-replay/sdk';
import { buildPoolConfig, groupByPortal, readBooks, resolveDatabaseUrl } from './localnet-replay/source';
import { parseReplayOptions } from './replay-ocf-database-on-localnet';

const words = readContractWords();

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
  const tooLarge = Object.assign(new Error('rejected'), {
    name: 'OcpContractError',
    classification: 'definite_rejection',
    context: { code: 'INVALID_ARGUMENT', cause: 'MaxViewSizeExceeded' },
  });
  assert.equal(outcomeOf(tooLarge).rule, 'ledger error INVALID_ARGUMENT');

  const contention = Object.assign(new Error('rejected'), {
    name: 'OcpContractError',
    classification: 'definite_rejection',
    context: { code: 'LOCAL_VERDICT_LOCKED_CONTRACTS', cause: 'locked', errorCategory: 2 },
  });
  assert.throws(() => outcomeOf(contention), contention);

  const invalid = { name: 'OcpValidationError', code: 'INVALID_FORMAT', fieldPath: 'vestings.12.amount' };
  assert.equal(outcomeOf(Object.assign(new Error('bad'), invalid)).rule, 'vestings[].amount: INVALID_FORMAT');

  const unknown = Object.assign(new Error('no answer'), { name: 'OcpContractError', classification: 'unknown' });
  assert.throws(() => outcomeOf(unknown), unknown);
});

void test('names the rule of a contract message and none of its data', () => {
  assert.equal(
    ruleOf('Stock plan 11111111-1111-4111-8111-111111111111 stock class not found: Zebulon-1', words),
    'Stock plan … stock class not found: …'
  );
  assert.equal(ruleOf('Zebulon Quux 12,500.00', words), '…');
});

void test('publishes no portal, object, name or value', () => {
  const secret = 'Zebulon';
  const result: BookResult = {
    portal: `${secret}-portal`,
    objects: 987654,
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
        rule: '/: invalid_type',
        message: secret,
        objects: [{ objectType: secret, objectId: secret }],
      },
    ],
    dependants: [
      {
        objects: [{ objectType: 'STOCK_PLAN', objectId: secret }],
        dependsOn: { objectType: 'STOCK_CLASS', objectId: secret },
        message: secret,
      },
    ],
    differences: [
      { kind: 'changed', entityType: 'stockPlan', objectId: secret, differences: [`names[0].x: "${secret}" !== "b"`] },
    ],
    warnings: { vestings_rounding: 2 },
    error: secret,
  };
  const report = buildPublicReport([result, { ...result, portal: 'other' }], {
    source: 'files',
    startedAt: new Date(),
    words,
    isObjectType: (type) => type === 'STOCK_PLAN',
    aborted: false,
  });
  const published = JSON.stringify(report) + renderPublicReport(report);
  assert.doesNotMatch(published, /Zebulon|987654/);
  assert.deepEqual(report.findings, [
    {
      stage: 'contract',
      objectType: 'STOCK_PLAN',
      rule: 'Stock plan … stock class not found: …',
      objects: 2,
      portals: 2,
    },
    { stage: 'read back', objectType: 'stockPlan', rule: 'changed names[].x', objects: 2, portals: 2 },
    { stage: 'schema', objectType: '-', rule: '/: invalid_type', objects: 2, portals: 2 },
  ]);
  assert.equal(report.status, 'failed');
});

void test('fails a replay that stopped before its last book', () => {
  const context = { source: 'files', startedAt: new Date(), words, isObjectType: () => true };
  assert.equal(buildPublicReport([], { ...context, aborted: true }).status, 'failed');
  assert.equal(buildPublicReport([], { ...context, aborted: false }).status, 'passed');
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
  assert.deepEqual(
    findSchemaRefusals([{ data }], replication as unknown as Sdk['replication']).map(({ rule }) => rule),
    ['vestings[].amount: invalid_type', '/: unrecognized_keys']
  );
});

void test('connects to the database only over verified TLS', () => {
  const config = buildPoolConfig('postgres://reader@db.example/ocf?sslmode=require', 'line\\nline');
  assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: 'line\nline' });
  assert.equal(config.connectionString, 'postgres://reader@db.example/ocf');
  assert.throws(() => buildPoolConfig('postgres://reader@db.example/ocf?sslmode=disable'), /TLS/);
  assert.throws(() => resolveDatabaseUrl('dev', { POSTGRES_DB_URL_MAINNET: 'postgres://db' }), /No dev database URL/);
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
});
