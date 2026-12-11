import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DECLARED_EXTENSION,
  checkDateTypes,
  checkExtensionLayout,
  checkExtensionSamples,
  declaredExtensionSchemas,
  localizeSchemaUrls,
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

void test("a hold record composes OCF's Object fields, not its object_type enum", () => {
  const objectSchema = {
    $id: `${OCF}/primitives/objects/Object.schema.json`,
    type: 'object',
    properties: {
      id: { type: 'string' },
      comments: { type: 'array', items: { type: 'string' } },
      object_type: { enum: ['ISSUER'] },
    },
    required: ['id', 'object_type'],
  };
  const holdSchema = (composition: Record<string, unknown>) => ({
    $id: `${EXT}/objects/Hold.schema.json`,
    ...composition,
    properties: { ...((composition.properties as object | undefined) ?? {}), object_type: { const: 'TX_STOCK_HOLD' } },
  });
  const samples = [
    {
      schema: 'objects/Hold.schema.json',
      label: 'a hold',
      valid: true,
      record: { object_type: 'TX_STOCK_HOLD', id: 'h', comments: ['c'] },
    },
  ];
  const check = (composition: Record<string, unknown>) =>
    checkExtensionSamples([objectSchema, holdSchema(composition)].map(localizeSchemaUrls), samples);

  assert.match(
    check({ allOf: [{ $ref: `${OCF}/primitives/objects/Object.schema.json` }] }).join('\n'),
    /a hold is rejected/
  );
  assert.deepEqual(
    check({
      properties: {
        id: { $ref: `${OCF}/primitives/objects/Object.schema.json#/properties/id` },
        comments: { $ref: `${OCF}/primitives/objects/Object.schema.json#/properties/comments` },
      },
    }),
    []
  );
});

void test('the extension layout refuses an amended OCF copy and records that skip OCF primitives', () => {
  const declared = declaredExtensionSchemas();
  const ocfRecord = (primitive: string) => ({
    allOf: [
      { $ref: `${OCF}/primitives/objects/transactions/Transaction.schema.json` },
      { $ref: `${OCF}/primitives/objects/transactions/SecurityTransaction.schema.json` },
      { $ref: `${EXT}/${primitive}` },
    ],
    properties: {
      id: { $ref: `${OCF}/primitives/objects/Object.schema.json#/properties/id` },
      comments: { $ref: `${OCF}/primitives/objects/Object.schema.json#/properties/comments` },
    },
    additionalProperties: false,
  });
  const profileFile = {
    properties: Object.fromEntries(
      Object.entries(DECLARED_EXTENSION.profileArrays).map(([name, record]) => [
        name,
        { type: 'array', items: { $ref: `${EXT}/${record}` } },
      ])
    ),
    required: Object.keys(DECLARED_EXTENSION.profileArrays),
    additionalProperties: false,
  };
  const schemas = (overrides: Record<string, Record<string, unknown>>) => (relativePath: string) =>
    overrides[relativePath] ??
    (relativePath === DECLARED_EXTENSION.profile.file
      ? profileFile
      : ocfRecord(DECLARED_EXTENSION.records[relativePath] ?? ''));

  assert.deepEqual(checkExtensionLayout(declared, new Set(), schemas({})), []);
  assert.equal(
    checkExtensionLayout(
      [...declared, 'enums/ObjectType.schema.json'],
      new Set(['enums/ObjectType.schema.json']),
      schemas({})
    ).length,
    2
  );
  const stockHold = 'objects/transactions/hold/StockHold.schema.json';
  assert.match(
    checkExtensionLayout(declared, new Set(), schemas({ [stockHold]: { ...ocfRecord(''), allOf: [] } })).join('\n'),
    /must compose exactly/
  );
});
