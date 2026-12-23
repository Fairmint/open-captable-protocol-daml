import { createHmac, randomBytes } from 'crypto';
import { globSync, readFileSync } from 'fs';

import { WRITING_STAGES, withoutIndices, type Findings, type ObjectRef, type Warning } from './book';
import type { SourceBook, SyncOff } from './source';

/** What the replay of one book found. It names real objects and may quote them. */
export interface BookResult extends Findings {
  portal: string;
  objects: number;
  durationMs: number;
  warnings: Warning[];
  /** Why the book could not be replayed to its end, which says nothing about its objects */
  error?: string;
}

/** How often one rule applies to objects of one type. */
interface RuleCount {
  objectType: string;
  rule: string;
  /** Objects of this type that the violations name, each once */
  objects: number;
  violations: number;
  portals: number;
}

interface Extent {
  portals: number;
  objects: number;
}

/** What anyone may read: rules, counts and aliases that hold for one run. */
export interface PublicReport {
  source: string;
  contracts: string | null;
  sdk: string | null;
  startedAt: string;
  durationMs: number;
  /** `incomplete` when any portal was not replayed to its end, whatever was found in the others */
  status: 'passed' | 'failed' | 'incomplete' | 'empty';
  /** `cut off` in every report written before the end, so in the one left behind by a run that was killed */
  stoppedEarly: false | 'ledger gone' | 'cut off';
  coverage: { snapshot: Extent; replayed: Extent; unfinished: Extent; notReached: Extent };
  /** What the database view leaves out: `null` when it could not be counted, absent for files */
  syncOff?: SyncOff | null;
  /** Objects the SDK or a contract refused, and objects left out because they name one of those */
  notWritten: { refused: number; dependants: number };
  findings: Array<RuleCount & { stage: string }>;
  warnings: RuleCount[];
  failedPortals: Array<{
    portal: string;
    refused: number;
    dependants: number;
    differences: number;
    completed: boolean;
  }>;
}

const ALIAS_KEY = randomBytes(32);

/** The same within one run and unlinkable outside it. */
export function aliasOf(portal: string): string {
  return `portal-${createHmac('sha256', ALIAS_KEY).update(portal).digest('hex').slice(0, 12)}`;
}

/** A message the contracts can put together: its fixed parts, with one value between each two. */
export type ContractMessage = readonly string[];

/** Every string of the contracts' source with what `<>` joins to it: their messages among other strings. */
export function readContractMessages(pattern = 'OpenCapTable-v*/daml/**/*.daml'): ContractMessage[] {
  return messagesIn(
    globSync(pattern)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
  );
}

export function messagesIn(source: string): ContractMessage[] {
  const code = source.replace(/("(?:[^"\\]|\\.)*")|--.*/g, (_, literal?: string) => literal ?? '');
  const messages: string[][] = [];
  /** Those that start with the variable `label`, which holds another of these strings and no data */
  const labelled = new Set<string[]>();
  let parts: string[] = [];
  // Every second piece is a string, and the others are the code before, between and after them
  code.split(/("(?:[^"\\]|\\.)*")/).forEach((piece, place) => {
    if (place % 2 === 1) {
      parts[parts.length - 1] += piece.slice(1, -1);
    } else if (parts.length > 0 && /^\s*<>\s*$/.test(piece)) {
      // The next string continues this part
    } else if (parts.length > 0 && /^\s*<>[\s\S]*<>\s*$/.test(piece) && isBalanced(piece) && !/\n\S/.test(piece)) {
      // A line without indentation would start another definition
      parts.push('');
    } else {
      if (/^\s*<>/.test(piece)) parts.push('');
      parts = /<>\s*$/.test(piece) ? ['', ''] : [''];
      messages.push(parts);
      if (/\blabel\s*<>\s*$/.test(piece)) labelled.add(parts);
    }
  });
  const hasWords = (message: ContractMessage): boolean => message.some((part) => /[a-z]{2}/i.test(part));
  const labels = messages.filter((message) => !labelled.has(message) && hasWords(message));
  const withLabels = [...labelled].flatMap(([, first, ...others]) =>
    labels.map((label) => [...label.slice(0, -1), `${label[label.length - 1]}${first}`, ...others])
  );
  return [...messages, ...withLabels].filter(hasWords);
}

function isBalanced(code: string): boolean {
  let open = 0;
  for (const character of code) {
    if (character === '(') open += 1;
    if (character === ')') open -= 1;
    if (open < 0) return false;
  }
  return open === 0;
}

/** The names of the fields of every OCF object and type: those of the contracts' own source. */
export function readFieldNames(pattern = 'OpenCapTable-v*/daml/**/*.daml'): Set<string> {
  const sources = globSync(pattern).map((file) => readFileSync(file, 'utf8'));
  // `type_` and `length_` avoid names that Daml reserves
  return new Set(sources.flatMap((source) => [...source.matchAll(/\b([a-z]\w*?)_?\s*:\s/g)].map(([, name]) => name)));
}

/** A field path with every name replaced that is not one of a field: an object can have fields with any name. */
export function publicPath(path: string, fields: ReadonlySet<string>): string {
  const names = path.split(/(\[\]|\.)/);
  return names.map((name) => (['', '[]', '.', '/'].includes(name) || fields.has(name) ? name : '…')).join('');
}

/** Whether a text has these parts in their order, with a value between each two and nothing before or after. */
function isMadeOf(text: string, parts: ContractMessage): boolean {
  if (parts.length === 1) return text === parts[0];
  if (!text.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const next = text.indexOf(part, at);
    if (next === -1) return false;
    at = next + part.length;
  }
  const end = parts[parts.length - 1];
  return text.length - end.length >= at && text.endsWith(end);
}

/**
 * The rule a refusal names: of the messages its text can be, the one with the most text of its own, without the values.
 * So only text of the contracts' source is shown, whatever the objects hold.
 */
export function ruleOf(text: string, messages: readonly ContractMessage[]): string {
  const rules = messages.filter((message) => isMadeOf(text, message)).map((message) => message.join('…'));
  if (rules.length === 0) return 'a message that is not one of the contracts';
  return rules.reduce((longest, rule) => (rule.length > longest.length ? rule : longest));
}

export function isFailed({ refusals, dependants, differences, error }: BookResult): boolean {
  return refusals.length + dependants.length + differences.length > 0 || error !== undefined;
}

export interface ReportContext {
  source: string;
  startedAt: Date;
  messages: readonly ContractMessage[];
  fields: ReadonlySet<string>;
  isObjectType: (objectType: string) => boolean;
  /** The whole snapshot, whether or not the replay reached it */
  books: readonly SourceBook[];
  /** The portals begun and not finished, for a report written while the replay still runs */
  running?: readonly string[] | undefined;
  syncOff?: SyncOff | null | undefined;
}

/** What tells an object from the others of its portal. One without an ID is only equal to itself. */
function keyOf(object: ObjectRef): unknown {
  return object.objectId === '' ? object : object.objectId;
}

function countObjects(found: ReadonlyArray<{ objects: readonly ObjectRef[] }>): number {
  return new Set(found.flatMap(({ objects }) => objects.map(keyOf))).size;
}

/** Counts the violations by group, and the objects and portals they name once each. */
class Tally<Group extends { objectType: string; rule: string }> {
  private readonly counts = new Map<string, { group: Group; violations: number; seen: Map<string, Set<unknown>> }>();

  add(portal: string, group: Group, objects: readonly ObjectRef[]): void {
    const key = JSON.stringify(Object.values(group));
    const count = this.counts.get(key) ?? { group, violations: 0, seen: new Map() };
    count.violations += 1;
    const seen = count.seen.get(portal) ?? new Set();
    for (const object of objects) seen.add(keyOf(object));
    count.seen.set(portal, seen);
    this.counts.set(key, count);
  }

  rows(): Array<Group & RuleCount> {
    return [...this.counts.values()]
      .map(({ group, violations, seen }) => ({
        ...group,
        objects: [...seen.values()].reduce((sum, { size }) => sum + size, 0),
        violations,
        portals: seen.size,
      }))
      .sort((a, b) => b.objects - a.objects);
  }
}

export function buildPublicReport(results: readonly BookResult[], context: ReportContext): PublicReport {
  const findings = new Tally<{ stage: string; objectType: string; rule: string }>();
  const warnings = new Tally<{ objectType: string; rule: string }>();
  /** The objects of a violation by type. One that names no object still counts */
  const byType = (objects: readonly ObjectRef[]): Array<[string, ObjectRef[]]> => {
    const types = new Map<string, ObjectRef[]>(objects.length === 0 ? [['-', []]] : []);
    for (const object of objects) {
      const objectType = context.isObjectType(object.objectType) ? object.objectType : '-';
      types.set(objectType, [...(types.get(objectType) ?? []), object]);
    }
    return [...types];
  };
  const withField = (field: string | undefined, rule: string): string =>
    field === undefined ? rule : `${publicPath(field, context.fields)}: ${rule}`;
  for (const { portal, refusals, differences, warnings: warned } of results) {
    for (const { stage, rule, field, message, objects } of refusals) {
      for (const [objectType, ofType] of byType(objects)) {
        findings.add(
          portal,
          { stage, objectType, rule: withField(field, rule ?? ruleOf(message, context.messages)) },
          ofType
        );
      }
    }
    for (const { kind, entityType, objectId, differences: fields } of differences) {
      const names = new Set(
        fields.map((field) => publicPath(withoutIndices(/^[\w.[\]]*/.exec(field)?.[0] ?? ''), context.fields))
      );
      const group = { stage: 'read back', objectType: entityType, rule: [kind, ...names].join(' ') };
      findings.add(portal, group, [{ objectType: entityType, objectId }]);
    }
    for (const { rule, field, objects } of warned) {
      for (const [objectType, ofType] of byType(objects)) {
        warnings.add(portal, { objectType, rule: withField(field, rule) }, ofType);
      }
    }
  }

  const extentOf = (found: ReadonlyArray<{ objects: number }>): Extent => ({
    portals: found.length,
    objects: found.reduce((sum, { objects }) => sum + objects, 0),
  });
  const { running } = context;
  const sizes = context.books.map(({ name, objects }) => ({ name, objects: objects.length }));
  const cutOff = sizes.filter(({ name }) => running?.includes(name));
  const reached = new Set([...results.map(({ portal }) => portal), ...(running ?? [])]);
  const coverage = {
    snapshot: extentOf(sizes),
    replayed: extentOf(results.filter(({ error }) => error === undefined)),
    unfinished: extentOf([...results.filter(({ error }) => error !== undefined), ...cutOff]),
    notReached: extentOf(sizes.filter(({ name }) => !reached.has(name))),
  };
  const failed = results.filter(isFailed);
  const complete = running === undefined && coverage.replayed.portals === coverage.snapshot.portals;
  const verdict = failed.length > 0 ? 'failed' : 'passed';
  return {
    source: context.source,
    contracts: process.env['GITHUB_SHA'] ?? null,
    sdk: process.env['OCP_REPLAY_SDK_SHA'] ?? null,
    startedAt: context.startedAt.toISOString(),
    durationMs: Date.now() - context.startedAt.getTime(),
    status: coverage.snapshot.objects === 0 ? 'empty' : complete ? verdict : 'incomplete',
    stoppedEarly: running !== undefined ? 'cut off' : coverage.notReached.portals > 0 ? 'ledger gone' : false,
    coverage,
    ...(context.syncOff === undefined ? {} : { syncOff: context.syncOff }),
    notWritten: {
      refused: results.reduce(
        (sum, { refusals }) => sum + countObjects(refusals.filter(({ stage }) => WRITING_STAGES.includes(stage))),
        0
      ),
      dependants: results.reduce((sum, { dependants }) => sum + countObjects(dependants), 0),
    },
    findings: findings.rows().sort((a, b) => a.stage.localeCompare(b.stage)),
    warnings: warnings.rows(),
    failedPortals: failed.map(({ portal, refusals, dependants, differences, error }) => ({
      portal: aliasOf(portal),
      refused: countObjects(refusals),
      dependants: countObjects(dependants),
      differences: differences.length,
      completed: error === undefined,
    })),
  };
}

function table(header: string[], rows: Array<Array<string | number>>): string[] {
  const line = (cells: Array<string | number>): string =>
    `| ${cells.map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line), ''];
}

const VERDICTS: Record<PublicReport['status'], string> = {
  passed: 'every portal was replayed to the end and nothing was refused or read back otherwise',
  failed: 'every portal was replayed to the end, with the findings below',
  incomplete: 'not every portal was replayed to the end, so the findings below cover only a part of the snapshot',
  empty: 'the source has no OCF objects, so nothing was tested',
};

function describeEnd(stoppedEarly: PublicReport['stoppedEarly']): string {
  if (stoppedEarly === false) return 'no';
  return stoppedEarly === 'cut off'
    ? '**yes**, the run was cut off, and this is what it had found until then'
    : '**yes**, after several portals in a row that could not be replayed, because the ledger no longer worked';
}

function describeSyncOff(syncOff: SyncOff | null): string {
  const reason = 'Not in the snapshot, because its on-chain sync is off';
  if (syncOff === null) return `- ${reason}: not counted, the database role could not run that query`;
  const { portals, objectsOfPortals, objects } = syncOff;
  return `- ${reason}: ${portals} portals with ${objectsOfPortals} objects, and ${objects} objects of other portals`;
}

export function renderPublicReport(report: PublicReport): string {
  const { status, coverage, syncOff, notWritten, findings, warnings, failedPortals } = report;
  const { snapshot, replayed, unfinished, notReached } = coverage;
  const lines = [
    '# OCF replay on LocalNet',
    '',
    `- Status: **${status.toUpperCase()}**: ${VERDICTS[status]}`,
    `- Stopped early: ${describeEnd(report.stoppedEarly)}`,
    `- Source: ${report.source}`,
    ...(syncOff === undefined ? [] : [describeSyncOff(syncOff)]),
    `- Contracts: \`${report.contracts ?? 'local'}\`, SDK: \`${report.sdk ?? 'local'}\``,
    `- Duration: ${Math.round(report.durationMs / 1000)}s`,
    '',
    ...table(
      ['', 'Portals', 'Objects'],
      [
        ['In the snapshot', snapshot.portals, snapshot.objects],
        ['Replayed to the end', replayed.portals, replayed.objects],
        ['Begun, but not finished', unfinished.portals, unfinished.objects],
        ['Not reached', notReached.portals, notReached.objects],
      ]
    ),
    `The SDK or a contract refused ${notWritten.refused} objects, which are not on the ledger. ` +
      `${notWritten.dependants} more were left out because they name one of those.`,
    '',
  ];
  const rowOf = ({ objectType, rule, objects, violations, portals }: RuleCount): Array<string | number> => [
    objectType,
    rule,
    objects === 0 ? 'none named' : objects,
    violations,
    portals,
  ];
  const header = ['Object type', 'Rule', 'Objects', 'Violations', 'Portals'];
  if (findings.length > 0) {
    lines.push(
      '## Findings by rule',
      '',
      'A row counts each object of its type once, however many violations name it. An object can be in several rows. ' +
        'Only `sdk` and `contract` keep an object off the ledger; one that `mapping`, `schema` or `book` refuses is ' +
        'still written.',
      '',
      ...table(
        ['Refused by', ...header],
        findings.map((finding) => [finding.stage, ...rowOf(finding)])
      )
    );
  }
  if (failedPortals.length > 0) {
    lines.push('## Portals with a finding', '', 'Counts of objects. The aliases hold for this run only.', '');
    lines.push(
      ...table(
        ['Portal', 'Refused', 'Left out as dependants', 'Read back otherwise', 'Replayed to the end'],
        failedPortals.map((row) => [
          row.portal,
          row.refused,
          row.dependants,
          row.differences,
          row.completed ? 'yes' : 'no',
        ])
      )
    );
  }
  if (warnings.length > 0) {
    lines.push(
      '## Warnings',
      '',
      'They do not fail the replay. The SDK takes an all-zero UUID in an optional reference for no reference: it is ' +
        'neither written nor compared, so it is not among the findings.',
      '',
      ...table(header, warnings.map(rowOf))
    );
  }
  return `${lines.join('\n')}\n`;
}
