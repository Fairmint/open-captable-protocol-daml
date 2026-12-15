import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import {
  DECLARED_EXTENSION,
  checkDateTypes,
  checkExtensionLayout,
  declaredExtensionSchemas,
  parseDataBody,
  pascalCase,
  resolveSchemaUrl,
  scanDamlSource,
} from './check-schema-gaps';

const OCF = 'https://raw.githubusercontent.com/Open-Cap-Table-Coalition/Open-Cap-Format-OCF/6d8c932/schema';
const EXT = 'https://raw.githubusercontent.com/Fairmint/open-captable-protocol-daml/main/ocf-extension/schema';

void test('resolves OCF and extension schema URLs to their roots', () => {
  assert.deepEqual(resolveSchemaUrl(`${OCF}/types/Date.schema.json`), {
    root: 'ocf',
    relativePath: 'types/Date.schema.json',
  });
  assert.deepEqual(resolveSchemaUrl(`${EXT}/enums/HoldType.schema.json`), {
    root: 'extension',
    relativePath: 'enums/HoldType.schema.json',
  });
  assert.equal(resolveSchemaUrl('https://example.com/x.json'), null);
});

void test('names enum constructors by the OCF value in PascalCase', () => {
  assert.equal(pascalCase('REGISTER_SETTLEMENT'), 'RegisterSettlement');
  assert.equal(pascalCase('NOT APPLICABLE'), 'NotApplicable');
  assert.equal(pascalCase('TX_STOCK_HOLD'), 'TxStockHold');
});

void test('parses records, enums and positional variants', () => {
  const record = parseDataBody('data X = X\n  with\n    id : Text\n    date : Optional Date\n');
  assert.deepEqual(
    [...record.fields.entries()],
    [
      ['id', 'Text'],
      ['date', 'Optional Date'],
    ]
  );
  assert.deepEqual(record.constructors, [{ name: 'X', kind: 'record' }]);

  const enumType = parseDataBody('data OcfHoldType\n  = OcfHoldTypeRegisterSettlement\n  | OcfHoldTypeStopTransfer\n');
  assert.deepEqual(
    enumType.constructors.map((c) => c.kind),
    ['nullary', 'nullary']
  );

  const variant = parseDataBody('data M\n  = MA A\n  | MB B\n');
  assert.deepEqual(
    variant.constructors.map((c) => c.kind),
    ['positional', 'positional']
  );
});

void test('attaches only the annotations directly above a data declaration', () => {
  const source = [
    `-- OCF TX_STOCK_HOLD record: a header, not an annotation`,
    'module M where',
    '',
    `-- OCF: ${OCF}/types/Ratio.schema.json`,
    '',
    'data Lost = Lost with x : Int',
    '',
    '-- Fairmint OCF extension: enums/HoldType.schema.json',
    'data OcfHoldType = OcfHoldTypeRegisterSettlement | OcfHoldTypeStopTransfer',
    '  deriving (Eq, Show)',
  ].join('\n');
  const { types } = scanDamlSource(source, 'M.daml');
  assert.deepEqual(
    types.map((t) => [t.typeName, t.annotations.map((a) => a.kind)]),
    [
      ['Lost', []],
      ['OcfHoldType', ['extension']],
    ]
  );
  assert.deepEqual(
    types[1].constructors.map((c) => c.name),
    ['OcfHoldTypeRegisterSettlement', 'OcfHoldTypeStopTransfer']
  );
});

void test('forbids Time and nested optional dates outside comments and module names', () => {
  assert.deepEqual(checkDateTypes('import DA.Time (time)\n-- a Time in a comment\nx = "Time"\n'), []);
  assert.equal(checkDateTypes('    date : Time\n').length, 1);
  assert.equal(checkDateTypes('    vested : Optional Time -- no\n').length, 1);
  assert.equal(checkDateTypes('    expiry : Optional (Optional Date)\n').length, 1);
});

void test('the extension layout refuses an amended OCF copy, an extension primitive and fields left to OCF', () => {
  const declared = declaredExtensionSchemas();
  const ocfFields: Record<string, string[]> = {
    'primitives/objects/transactions/Transaction.schema.json': ['date'],
    'primitives/objects/transactions/SecurityTransaction.schema.json': ['security_id'],
  };
  const record = (objectType: string) => ({
    type: 'object',
    required: Object.values(DECLARED_EXTENSION.records).find((r) => r.objectType === objectType)?.required ?? [],
    allOf: [
      { $ref: `${OCF}/primitives/objects/transactions/Transaction.schema.json` },
      { $ref: `${OCF}/primitives/objects/transactions/SecurityTransaction.schema.json` },
    ],
    properties: {
      object_type: { const: objectType },
      id: { type: 'string' },
      comments: { type: 'array', items: { type: 'string' } },
      date: {},
      security_id: {},
    },
    additionalProperties: false,
  });
  const profileFile: Record<string, unknown> = {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(DECLARED_EXTENSION.profileArrays).map(([name, file]) => [
        name,
        { type: 'array', items: { $ref: `${EXT}/${file}` } },
      ])
    ),
    required: Object.keys(DECLARED_EXTENSION.profileArrays),
    additionalProperties: false,
  };
  const stockHold = 'objects/transactions/hold/StockHold.schema.json';
  const check = (
    override?: Record<string, unknown>,
    files = declared,
    ocfFiles = new Set<string>(),
    profile = profileFile
  ) =>
    checkExtensionLayout(
      files,
      ocfFiles,
      (relativePath) =>
        relativePath === stockHold && override
          ? override
          : relativePath === DECLARED_EXTENSION.profile.file
            ? profile
            : record(
                relativePath in DECLARED_EXTENSION.records ? DECLARED_EXTENSION.records[relativePath].objectType : ''
              ),
      (relativePath) => ocfFields[relativePath] ?? []
    ).join('\n');

  assert.equal(check(), '');
  const shadow = 'enums/ObjectType.schema.json';
  assert.match(
    check(undefined, [...declared, shadow], new Set([shadow])),
    /unexpected enums\/ObjectType.*shadows an OCF/s
  );

  const valid = record('TX_STOCK_HOLD');
  const primitive = `${EXT}/primitives/objects/transactions/hold/Hold.schema.json`;
  assert.match(check({ ...valid, allOf: [...valid.allOf, { $ref: primitive }] }), /must compose exactly/);
  assert.match(
    check({
      ...valid,
      properties: { ...valid.properties, extra: { $ref: `${OCF}/primitives/objects/Object.schema.json` } },
    }),
    /refers to .*Object\.schema\.json/
  );
  assert.match(
    check({
      ...valid,
      properties: { ...valid.properties, id: { $ref: `${OCF}/primitives/objects/Object.schema.json#/properties/id` } },
    }),
    /"id" must be declared/
  );
  const { security_id: _securityId, ...leftToOcf } = valid.properties;
  assert.match(check({ ...valid, properties: leftToOcf }), /missing security_id/);
  assert.match(check(record('TX_STOCK_HOLD_CANCELLATION')), /"object_type" must be the const TX_STOCK_HOLD/);
  assert.match(check({ ...valid, additionalProperties: undefined }), /must forbid additional properties/);
  assert.match(
    check({ ...valid, required: valid.required.filter((field) => field !== 'reason_text') }),
    /must require exactly/
  );
  assert.match(check({ ...valid, type: undefined }), /must be of type object/);
  assert.match(
    check(undefined, declared, new Set(), { ...profileFile, type: undefined }),
    /each an array of its record/
  );
  const [firstArray] = Object.keys(DECLARED_EXTENSION.profileArrays);
  const untypedArray = {
    ...profileFile,
    properties: {
      ...(profileFile.properties as Record<string, Record<string, unknown>>),
      [firstArray]: { items: { $ref: `${EXT}/${Object.values(DECLARED_EXTENSION.profileArrays)[0]}` } },
    },
  };
  assert.match(check(undefined, declared, new Set(), untypedArray), /each an array of its record/);
});

void test('the hold quantity pattern accepts exactly the OCF Numerics greater than zero', () => {
  const schema = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        'ocf-extension',
        'schema',
        'objects',
        'transactions',
        'hold',
        'StockHold.schema.json'
      ),
      'utf8'
    )
  ) as {
    properties: { quantity: Record<string, unknown> };
    definitions: Record<string, { type?: string; pattern?: string } | undefined>;
  };
  // Test the pattern `quantity` actually uses: a reference to a local definition, nothing inline beside it.
  const { quantity } = schema.properties;
  assert.deepEqual(Object.keys(quantity).sort(), ['$ref', 'description']);
  const ref = String(quantity.$ref);
  assert.match(ref, /^#\/definitions\/[A-Za-z]+$/u);
  const definition = schema.definitions[ref.slice('#/definitions/'.length)];
  assert.ok(definition?.type === 'string' && typeof definition.pattern === 'string');
  const source = definition.pattern;
  const pattern = new RegExp(source, 'u');
  assert.ok(!source.includes('(?'), 'no lookaround or other extended groups');
  const numeric = /^[+-]?[0-9]+(\.[0-9]{1,10})?$/u;
  const positive = (s: string): boolean => numeric.test(s) && !s.startsWith('-') && /[1-9]/u.test(s);

  const candidates: string[] = [];
  const alphabet = ['0', '1', '9', '.', '+', '-'];
  const extend = (prefix: string, depth: number): void => {
    candidates.push(prefix);
    if (depth > 0) for (const c of alphabet) extend(prefix + c, depth - 1);
  };
  extend('', 7);
  for (const integer of ['', '0', '00', '1', '10']) {
    for (let digits = 8; digits <= 12; digits++) {
      for (let one = 0; one <= digits; one++) {
        const fraction = Array.from({ length: digits }, (_, i) => (i === one ? '1' : '0')).join('');
        candidates.push(`${integer}.${fraction}`, `+${integer}.${fraction}`);
      }
    }
  }

  const wrong = candidates.filter((s) => pattern.test(s) !== positive(s));
  assert.deepEqual(wrong.slice(0, 10), []);

  // Overlapping repeats such as `[0-9]*[1-9][0-9]*` backtrack quadratically on a long run of digits that ends badly
  // (about 45 s here); an unambiguous pattern rejects it in well under a millisecond.
  for (const hostile of [`${'1'.repeat(200_000)}x`, `${'0'.repeat(200_000)}x`, `0.${'0'.repeat(200_000)}x`]) {
    const started = process.hrtime.bigint();
    assert.equal(pattern.test(hostile), false);
    assert.ok(
      process.hrtime.bigint() - started < 500_000_000n,
      'the pattern rejects a long malformed quantity quickly'
    );
  }
});
