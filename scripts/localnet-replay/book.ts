import type { ReplicationSdk, Sdk, UpdateOperation } from './sdk';

/** One committed OCF object. `category` is how the database files it; a file of objects has none. */
export interface SourceObject {
  data: unknown;
  category?: { type: string; subtype: string | null };
}

export interface ObjectRef {
  objectType: string;
  objectId: string;
}

/**
 * Who refuses an object:
 *
 * - `mapping`: the database files it as another type than its `object_type`
 * - `schema`: the strict OCF schema
 * - `book`: an error of the SDK's `validateOcfBook`
 * - `sdk`: the SDK, which cannot plan or convert it
 * - `contract`: the ledger
 */
export type RefusalStage = 'mapping' | 'schema' | 'book' | 'sdk' | 'contract';

/** Who keeps an object from being written; the other checks only judge it. */
export const WRITING_STAGES: readonly RefusalStage[] = ['sdk', 'contract'];

export interface Refusal {
  stage: RefusalStage;
  /** A name without data of the object, or for `contract` nothing: its rule is read off the message */
  rule: string | null;
  /** The field the rule is about. A path can have names from the object itself */
  field?: string;
  /** May quote the object */
  message: string;
  /** The refused object first, then those only written with it. For `book`, every object the violation names */
  objects: ObjectRef[];
}

/** Something to know about objects that refuses none of them. */
export interface Warning {
  /** A name without data of the objects */
  rule: string;
  /** The field the rule is about. A path can have names from the object itself */
  field?: string;
  objects: ObjectRef[];
}

/** An object that is not written because it names one that was refused. */
export interface Dependant {
  objects: ObjectRef[];
  dependsOn: ObjectRef;
  message: string;
}

export interface Difference {
  kind: 'missing' | 'changed' | 'extra';
  entityType: string;
  objectId: string;
  /** May quote the object */
  differences: readonly string[];
}

/** What writing a book to the ledger found, as far as it got. */
export interface Findings {
  refusals: Refusal[];
  /** Objects left out because they name a refused one */
  dependants: Dependant[];
  /** What the ledger holds otherwise than the source, but for the objects not written */
  differences: Difference[];
}

/** `null` when the ledger took the operations, otherwise why it did not. */
export type WriteOutcome = Pick<Refusal, 'stage' | 'rule' | 'field' | 'message'> | null;

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function refOf(data: unknown): ObjectRef {
  const { object_type: objectType, id } = fieldsOf(data);
  return { objectType: text(objectType), objectId: text(id) };
}

/** A field path that is the same for every element of an array. */
export function withoutIndices(fieldPath: string): string {
  return fieldPath.replace(/\[\d+\]|\.\d+(?=\.|$)/g, '[]');
}

/** Every object the database files under another type than its own. */
export function findMappingRefusals(objects: readonly SourceObject[], sdk: Sdk): Refusal[] {
  return objects.flatMap(({ data, category }) => {
    if (category === undefined) return [];
    const ref = refOf(data);
    const { normalizeObjectType, mapCategorizedTypeToEntityType } = sdk.replication;
    const filed = mapCategorizedTypeToEntityType(
      category.type,
      category.subtype === null ? null : normalizeObjectType(category.subtype)
    );
    const own = sdk.mapOcfObjectTypeToEntityType(normalizeObjectType(ref.objectType));
    if (filed !== null && filed === own) return [];
    const message = `Filed as ${category.type}/${category.subtype ?? '-'}, but its object_type is ${ref.objectType}`;
    return [{ stage: 'mapping', rule: 'filed_as_another_type', message, objects: [ref] }];
  });
}

/** Every object the strict OCF schema refuses, once per rule. It judges the raw object, before the SDK normalizes it. */
export function findSchemaRefusals(objects: readonly SourceObject[], { getOcfSchema }: ReplicationSdk): Refusal[] {
  return objects.flatMap(({ data }) => {
    const ref = refOf(data);
    let schema: ReturnType<typeof getOcfSchema>;
    try {
      schema = getOcfSchema(ref.objectType);
    } catch (error) {
      return [{ stage: 'schema', rule: 'no_schema_of_this_object_type', message: messageOf(error), objects: [ref] }];
    }
    const refusals = new Map<string, Refusal>();
    for (const { path, code, message } of schema.safeParse(data).error?.issues ?? []) {
      const place = path.map(String).join('.') || '/';
      const field = withoutIndices(place);
      const earlier = refusals.get(`${field}: ${code}`);
      const texts = `${earlier ? `${earlier.message}; ` : ''}${place}: ${message}`;
      refusals.set(`${field}: ${code}`, { stage: 'schema', rule: code, field, message: texts, objects: [ref] });
    }
    return [...refusals.values()];
  });
}

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function zeroUuidPaths(value: unknown, at = ''): string[] {
  if (value === ZERO_UUID) return [at];
  if (Array.isArray(value)) return value.flatMap((item, index) => zeroUuidPaths(item, `${at}[${index}]`));
  return Object.entries(fieldsOf(value)).flatMap(([key, field]) => zeroUuidPaths(field, at ? `${at}.${key}` : key));
}

/**
 * One warning for each all-zero UUID that the SDK takes for no reference. It leaves them out of what it writes and of
 * both sides of the comparison, so nothing else shows that the ledger does not hold them.
 */
export function findDroppedReferences(
  objects: readonly SourceObject[],
  { normalizeOcfData }: ReplicationSdk
): Warning[] {
  return objects.flatMap(({ data }) => {
    const paths = zeroUuidPaths(data);
    if (paths.length === 0) return [];
    let kept: Set<string>;
    try {
      kept = new Set(zeroUuidPaths(normalizeOcfData(data)));
    } catch {
      return []; // The SDK does not write this object at all, which is a refusal
    }
    const ref = refOf(data);
    return paths
      .filter((path) => !kept.has(path))
      .map((path) => ({ rule: 'all-zero UUID dropped', field: withoutIndices(path), objects: [ref] }));
  });
}

/** The errors and the warnings of the SDK's whole-book validator. */
export function findBookRefusals(
  objects: readonly SourceObject[],
  sdk: Sdk
): { refusals: Refusal[]; warnings: Warning[] } {
  const refsById = new Map<string, ObjectRef>();
  for (const { data } of objects) refsById.set(refOf(data).objectId, refOf(data));
  const refusals: Refusal[] = [];
  const warnings: Warning[] = [];
  for (const { rule, severity, message, recordIds } of sdk.validateOcfBook(objects.map(({ data }) => data))
    .violations) {
    const refs = recordIds.flatMap((id) => refsById.get(id) ?? []);
    if (severity === 'warning') warnings.push({ rule, objects: refs });
    else refusals.push({ stage: 'book', rule, message, objects: refs });
  }
  return { refusals, warnings };
}

/** The OCF objects an operation writes: the event first, then the issuances written with it. */
export function objectsOf(operation: UpdateOperation): Fields[] {
  return Object.values(operation)
    .flat()
    .filter((value): value is Fields => text(fieldsOf(value)['object_type']) !== '');
}

/** Whether the text has this ID, and not only as a part of a longer one. */
function hasId(message: string, id: string): boolean {
  const isPartOfId = (character: string | undefined): boolean => character !== undefined && /[\w-]/.test(character);
  for (let at = message.indexOf(id); at !== -1; at = message.indexOf(id, at + 1)) {
    if (!isPartOfId(message[at - 1]) && !isPartOfId(message[at + id.length])) return true;
  }
  return false;
}

/** The refused object an operation names, if the refusal is about that one missing. */
function missingObject(operation: UpdateOperation, message: string, refused: readonly Fields[]): ObjectRef | null {
  const named = JSON.stringify(operation);
  // A contract quotes the IDs of what it refuses too. An earlier refused object with the same ID is not the reason
  const own = objectsOf(operation).flatMap((data) =>
    text(data['object_type']).endsWith('_ISSUANCE') ? [data['id'], data['security_id']] : [data['id']]
  );
  for (const data of refused) {
    for (const id of [data['id'], data['security_id']]) {
      if (typeof id !== 'string' || id === '' || own.includes(id)) continue;
      if (hasId(message, id) && named.includes(JSON.stringify(id))) return refOf(data);
    }
  }
  return null;
}

/**
 * Write the updates in order and go on past what is refused. A refused update is written again in halves, down to the
 * operations that are refused on their own, so every refused object is found and all others are written. That holds for
 * the updates of `planBook`: it puts an object after all it names, and a split in an update with nothing else. What is
 * found goes into the findings at once, so none is lost if a write fails for another reason.
 */
export async function writeUpdates(
  updates: ReadonlyArray<readonly UpdateOperation[]>,
  write: (operations: readonly UpdateOperation[]) => Promise<WriteOutcome>,
  { refusals, dependants }: Pick<Findings, 'refusals' | 'dependants'>,
  unwritten: readonly unknown[] = []
): Promise<void> {
  const refused = unwritten.map(fieldsOf);

  const attempt = async (operations: readonly UpdateOperation[]): Promise<void> => {
    const outcome = await write(operations);
    if (outcome === null) return;
    // A class frozen for a split must be unfrozen by the same update
    const frozen = operations.some(({ kind }) => kind === 'freezeClass');
    if (operations.length > 1 && !frozen) {
      const middle = Math.ceil(operations.length / 2);
      await attempt(operations.slice(0, middle));
      await attempt(operations.slice(middle));
      return;
    }
    const written = operations.flatMap(objectsOf);
    const objects = written.map(refOf);
    const dependsOn = operations
      .map((operation) => missingObject(operation, outcome.message, refused))
      .find((ref) => ref !== null);
    if (dependsOn) dependants.push({ objects, dependsOn, message: outcome.message });
    else refusals.push({ ...outcome, objects });
    refused.push(...written);
  };

  for (const operations of updates) await attempt(operations);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
