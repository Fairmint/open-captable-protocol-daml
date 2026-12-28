#!/usr/bin/env tsx

import { appendFileSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { parseArgs } from 'util';

import {
  findBookRefusals,
  findDroppedReferences,
  findMappingRefusals,
  findSchemaRefusals,
  messageOf,
} from './localnet-replay/book';
import { connect, isLedgerWorking, replayBook, type ReplayLedger } from './localnet-replay/ledger';
import {
  aliasOf,
  buildPublicReport,
  isFailed,
  readContractMessages,
  readFieldNames,
  renderPublicReport,
  type BookResult,
  type PublicReport,
  type ReportContext,
} from './localnet-replay/report';
import { loadSdk, type Sdk } from './localnet-replay/sdk';
import { readBooks, readDatabase, type Database, type SourceBook } from './localnet-replay/source';

const USAGE = `
Usage: npm run replay-ocf:localnet -- [options]

Rebuild every OCF cap table of a read-only database snapshot, or of a directory, on LocalNet or a dpm sandbox, and
report every object the OCF schema, the SDK or the contracts refuse.

  --database <dev|production>  The database to replay (default: dev). Its URL comes from POSTGRES_DB_URL
  --portal-id <uuid>           Replay only this portal of the database
  --books <directory>          Replay these files instead: one JSON array of OCF objects per book
  --report-dir <path>          Where to write summary.json and summary.md, which hold no names, IDs or amounts
  --concurrency <n>            How many books to write at a time (default: 4)

Standard output has one line of JSON per book with everything found. It holds real identifiers: never publish it.
`;

/** After this many books in a row that could not be replayed, see whether that is because of the ledger. */
const MAX_CONSECUTIVE_ERRORS = 5;

export interface ReplayOptions {
  database: Database;
  portalId?: string;
  books?: string;
  reportDir: string;
  concurrency: number;
}

export function parseReplayOptions(args: string[]): ReplayOptions {
  const { values } = parseArgs({
    args,
    options: {
      database: { type: 'string', default: 'dev' },
      'portal-id': { type: 'string' },
      books: { type: 'string' },
      'report-dir': { type: 'string', default: 'artifacts/ocf-localnet-replay' },
      concurrency: { type: 'string', default: '4' },
    },
  });
  const { database, books, 'portal-id': portalId } = values;
  if (database !== 'dev' && database !== 'production') throw new Error('--database must be dev or production');
  if (portalId !== undefined && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(portalId)) {
    throw new Error('--portal-id must be a UUID');
  }
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a positive integer');
  return {
    database,
    ...(portalId !== undefined ? { portalId } : {}),
    ...(books !== undefined ? { books } : {}),
    reportDir: path.resolve(values['report-dir']),
    concurrency,
  };
}

export async function replay(book: SourceBook, partyHint: string, sdk: Sdk, ledger: ReplayLedger): Promise<BookResult> {
  const startedAt = Date.now();
  const { name: portal, objects } = book;
  const result: BookResult = {
    portal,
    objects: objects.length,
    durationMs: 0,
    refusals: [],
    dependants: [],
    differences: [],
    warnings: [],
  };
  try {
    result.refusals.push(...findMappingRefusals(objects, sdk), ...findSchemaRefusals(objects, sdk.replication));
    result.warnings.push(...findDroppedReferences(objects, sdk.replication));
    const { refusals, warnings } = findBookRefusals(objects, sdk);
    result.refusals.push(...refusals);
    result.warnings.push(...warnings);
    const source = objects.map(({ data }) => data);
    await replayBook(ledger, partyHint, source, result);
  } catch (error) {
    result.error = messageOf(error);
  }
  result.durationMs = Date.now() - startedAt;
  return result;
}

export function describeSource({ books, database, portalId }: ReplayOptions): string {
  if (books !== undefined) return 'files';
  return `${portalId === undefined ? '' : 'only one portal of the '}${database} database (read-only snapshot)`;
}

/** Told whenever a worker is done with a book, with the results so far and the portals that are being replayed. */
type OnProgress = (results: readonly BookResult[], running: readonly string[]) => void;

/** Replays the books, or as many as it can before the ledger is gone. */
export async function replayAll(
  books: readonly SourceBook[],
  sdk: Sdk,
  concurrency: number,
  onProgress: OnProgress = () => undefined,
  connectTo = connect
): Promise<BookResult[]> {
  if (books.length === 0) return [];
  const ledger = await connectTo(sdk);
  const results: BookResult[] = [];
  const running = new Set<string>();
  const waiting = [...books.entries()];
  let consecutiveErrors = 0;
  const work = async (): Promise<void> => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      const [place, book] = next;
      running.add(book.name);
      onProgress(results, [...running]);
      const result = await replay(book, String(place), sdk, ledger);
      results.push(result);
      running.delete(book.name);
      console.log(JSON.stringify({ alias: aliasOf(book.name), ...result }));
      consecutiveErrors = result.error === undefined ? 0 : consecutiveErrors + 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        if (!(await isLedgerWorking(ledger, `${place}-check`))) break;
        consecutiveErrors = 0;
      }
    }
    onProgress(results, [...running]);
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  return results;
}

/** Replays the source and keeps its report up to date, so that a run that is cut off leaves one too. */
export async function run(options: ReplayOptions, sdk = loadSdk(), connectTo = connect): Promise<boolean> {
  const startedAt = new Date();
  const { books, syncOff } =
    options.books === undefined
      ? await readDatabase(options.database, options.portalId)
      : { books: readBooks(options.books), syncOff: undefined };
  const context: ReportContext = {
    source: describeSource(options),
    books,
    syncOff,
    startedAt,
    messages: readContractMessages(),
    fields: readFieldNames(),
    isObjectType: (type) => sdk.mapOcfObjectTypeToEntityType(sdk.replication.normalizeObjectType(type)) !== null,
  };
  mkdirSync(options.reportDir, { recursive: true });
  const writeReport = (results: readonly BookResult[], running?: readonly string[]): PublicReport => {
    const report = buildPublicReport(results, { ...context, running });
    writeFileSync(path.join(options.reportDir, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(path.join(options.reportDir, 'summary.md'), renderPublicReport(report));
    return report;
  };
  writeReport([], []);
  const results = await replayAll(books, sdk, options.concurrency, writeReport, connectTo);
  const report = writeReport(results);
  if (process.env['GITHUB_STEP_SUMMARY']) {
    appendFileSync(process.env['GITHUB_STEP_SUMMARY'], renderPublicReport(report));
  }
  console.log(`Reached ${results.length} of ${books.length} books, ${results.filter(isFailed).length} with findings.`);
  return report.status === 'passed';
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  if (!(await run(parseReplayOptions(process.argv.slice(2))))) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
