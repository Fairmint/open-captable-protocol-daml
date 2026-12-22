import { createHmac, randomBytes } from 'crypto';
import { globSync, readFileSync } from 'fs';

import { withoutIndices, type Findings } from './book';

/** What the replay of one book found. It names real objects and may quote them. */
export interface BookResult extends Findings {
  portal: string;
  objects: number;
  durationMs: number;
  /** How often each rule of the SDK's book validator only warns */
  warnings: Record<string, number>;
  /** Why the book could not be replayed to its end, which says nothing about its objects */
  error?: string;
}

interface Finding {
  stage: string;
  objectType: string;
  rule: string;
  objects: number;
  portals: number;
}

/** What anyone may read: rules, counts of failures and aliases that hold for one run. */
export interface PublicReport {
  source: string;
  contracts: string | null;
  sdk: string | null;
  startedAt: string;
  durationMs: number;
  status: 'passed' | 'failed';
  findings: Finding[];
  dependants: number;
  warnings: Record<string, number>;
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

/** The words of the contracts' own messages: every string literal of their source, and the object types they show. */
export function readContractWords(pattern = 'OpenCapTable-v*/daml/**/*.daml'): Set<string> {
  const words = new Set<string>();
  for (const file of globSync(pattern)) {
    const source = readFileSync(file, 'utf8');
    for (const [, literal] of source.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      for (const word of literal.match(/[A-Za-z'-]+/g) ?? []) words.add(word);
    }
    for (const [name] of source.matchAll(/\bOcfObjectType\w+/g)) words.add(name);
  }
  return words;
}

/** The text of a refusal with everything but the contracts' own words replaced, so that it names a rule and no data. */
export function ruleOf(message: string, words: ReadonlySet<string>): string {
  const kept = message.split(/\s+/).map((token) => {
    const [, before, word, after] = /^([("']*)([\s\S]*?)([)"':;,.]*)$/.exec(token) ?? [];
    return word === '' || words.has(word) ? `${before}${word}${after}` : '…';
  });
  return kept.filter((token, place) => token !== '…' || kept[place - 1] !== '…').join(' ');
}

export function isFailed({ refusals, dependants, differences, error }: BookResult): boolean {
  return refusals.length + dependants.length + differences.length > 0 || error !== undefined;
}

export interface ReportContext {
  source: string;
  startedAt: Date;
  words: ReadonlySet<string>;
  isObjectType: (objectType: string) => boolean;
  /** The replay stopped before it reached every book */
  aborted: boolean;
}

export function buildPublicReport(results: readonly BookResult[], context: ReportContext): PublicReport {
  const findings = new Map<string, Finding & { seenIn: Set<string> }>();
  const warnings: Record<string, number> = {};
  const add = (portal: string, stage: string, objectType: string, rule: string): void => {
    const key = JSON.stringify([stage, objectType, rule]);
    const finding = findings.get(key) ?? { stage, objectType, rule, objects: 0, portals: 0, seenIn: new Set() };
    finding.objects += 1;
    finding.seenIn.add(portal);
    findings.set(key, finding);
  };
  for (const { portal, refusals, differences, warnings: warned } of results) {
    for (const { stage, rule, message, objects } of refusals) {
      const objectType = objects[0]?.objectType ?? '';
      add(portal, stage, context.isObjectType(objectType) ? objectType : '-', rule ?? ruleOf(message, context.words));
    }
    for (const { kind, entityType, differences: fields } of differences) {
      const names = new Set(fields.map((field) => withoutIndices(/^[\w.[\]]*/.exec(field)?.[0] ?? '')));
      add(portal, 'read back', entityType, [kind, ...names].join(' '));
    }
    for (const [rule, count] of Object.entries(warned)) warnings[rule] = (warnings[rule] ?? 0) + count;
  }
  const failed = results.filter(isFailed);
  return {
    source: context.source,
    contracts: process.env['GITHUB_SHA'] ?? null,
    sdk: process.env['OCP_REPLAY_SDK_SHA'] ?? null,
    startedAt: context.startedAt.toISOString(),
    durationMs: Date.now() - context.startedAt.getTime(),
    status: failed.length > 0 || context.aborted ? 'failed' : 'passed',
    findings: [...findings.values()]
      .map(({ seenIn, ...finding }) => ({ ...finding, portals: seenIn.size }))
      .sort((a, b) => a.stage.localeCompare(b.stage) || b.objects - a.objects),
    dependants: failed.reduce((sum, { dependants }) => sum + dependants.length, 0),
    warnings,
    failedPortals: failed.map(({ portal, refusals, dependants, differences, error }) => ({
      portal: aliasOf(portal),
      refused: refusals.length,
      dependants: dependants.length,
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

export function renderPublicReport(report: PublicReport): string {
  const { findings, warnings, failedPortals } = report;
  const lines = [
    '# OCF replay on LocalNet',
    '',
    `- Status: **${report.status.toUpperCase()}**`,
    `- Source: ${report.source}`,
    `- Contracts: \`${report.contracts ?? 'local'}\`, SDK: \`${report.sdk ?? 'local'}\``,
    `- Duration: ${Math.round(report.durationMs / 1000)}s`,
    '',
  ];
  if (findings.length > 0) {
    lines.push('## Refused objects by rule', '');
    lines.push(
      ...table(
        ['Refused by', 'Object type', 'Rule', 'Objects', 'Portals'],
        findings.map(({ stage, objectType, rule, objects, portals }) => [stage, objectType, rule, objects, portals])
      )
    );
    if (report.dependants > 0) {
      lines.push(`${report.dependants} more operations were left out because they name a refused object.`, '');
    }
  }
  if (failedPortals.length > 0) {
    lines.push('## Portals with a finding', '', 'The aliases hold for this run only.', '');
    lines.push(
      ...table(
        ['Portal', 'Refusals', 'Left out as dependants', 'Read back otherwise', 'Replayed to the end'],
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
  if (Object.keys(warnings).length > 0) {
    lines.push('## Warnings of the SDK book validator', '');
    lines.push(
      ...table(
        ['Rule', 'Findings'],
        Object.entries(warnings).sort((a, b) => b[1] - a[1])
      )
    );
  }
  return `${lines.join('\n')}\n`;
}
