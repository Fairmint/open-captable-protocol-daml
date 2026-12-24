import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Pool, type ClientBase, type PoolConfig } from 'pg';

import { messageOf, type SourceObject } from './book';

export type Database = 'dev' | 'production';

export interface SourceBook {
  /** The portal ID, or the name of the file */
  name: string;
  objects: SourceObject[];
}

/** What has OCF objects in the database but is not in the view the replay reads. */
export interface SyncOff {
  /** Portals whose on-chain sync is off */
  portals: number;
  objectsOfPortals: number;
  /** Objects of the other portals of which no version has its on-chain sync on, such as drafts */
  objects: number;
}

export interface Snapshot {
  books: SourceBook[];
  /** `null` when it could not be counted */
  syncOff: SyncOff | null;
}

const POSTGRES_SSL_QUERY_KEYS = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert'];

const DATABASE_URL_VARIABLES: Record<Database, readonly string[]> = {
  dev: ['POSTGRES_DB_URL', 'POSTGRES_DB_URL_DEVNET', 'POSTGRES_DB_URL_APP_DEV'],
  production: ['POSTGRES_DB_URL', 'POSTGRES_DB_URL_MAINNET', 'POSTGRES_DB_URL_APP_PROD'],
};

export function resolveDatabaseUrl(database: Database, env: NodeJS.ProcessEnv = process.env): string {
  const variables = DATABASE_URL_VARIABLES[database];
  const url = variables.map((name) => env[name]?.trim()).find((value) => value !== undefined && value !== '');
  if (url === undefined) throw new Error(`No ${database} database URL. Expected one of: ${variables.join(', ')}`);
  return url;
}

/** TLS is always on and verified, whatever the URL says. */
export function buildPoolConfig(connectionString: string, sslCa?: string): PoolConfig {
  // The error of `new URL` quotes the whole URL, with its password
  if (!URL.canParse(connectionString)) throw new Error('The database URL is not a valid URL');
  const url = new URL(connectionString);
  const sslMode = url.searchParams.get('sslmode')?.toLowerCase();
  const ssl = url.searchParams.get('ssl')?.toLowerCase();
  if (sslMode === 'disable' || ssl === 'false' || ssl === '0') throw new Error('The database URL must not disable TLS');
  for (const key of POSTGRES_SSL_QUERY_KEYS) url.searchParams.delete(key);
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, ...(sslCa ? { ca: sslCa.replace(/\\n/g, '\n') } : {}) },
    max: 1,
    application_name: 'ocp-localnet-replay-ci',
  };
}

interface Row {
  portal_id: string;
  type: string;
  subtype: string | null;
  ocf_data: unknown;
}

export function groupByPortal(rows: readonly Row[]): SourceBook[] {
  const books = new Map<string, SourceObject[]>();
  for (const { portal_id: portalId, type, subtype, ocf_data: data } of rows) {
    const objects = books.get(portalId) ?? [];
    objects.push({ data, category: { type, subtype } });
    books.set(portalId, objects);
  }
  return [...books].map(([name, objects]) => ({ name, objects }));
}

/** Counts what `latest_ocf_objects` leaves out. The role may be allowed to read that view only. */
async function countSyncOff(client: Pick<ClientBase, 'query'>, portalId?: string): Promise<SyncOff | null> {
  await client.query('SAVEPOINT sync_off');
  try {
    await client.query("SET LOCAL statement_timeout = '1min'");
    const { rows } = await client.query<SyncOff>(
      `SELECT count(DISTINCT o.portal_id) FILTER (WHERE NOT o.portal_on)::int AS portals,
              count(*) FILTER (WHERE NOT o.portal_on)::int AS "objectsOfPortals",
              count(*) FILTER (WHERE o.portal_on AND NOT o.object_on)::int AS objects
       FROM (
         SELECT portal_id, COALESCE(p.sync_captable_onchain, true) AS portal_on, bool_or(sync_onchain) AS object_on
         FROM ocf_objects LEFT JOIN portal p ON p.id = portal_id
         WHERE ($1::uuid IS NULL OR portal_id = $1::uuid)
         GROUP BY portal_id, ocf_objects.id, p.sync_captable_onchain
       ) o`,
      [portalId ?? null]
    );
    return rows[0] ?? null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT sync_off');
    console.log(`Could not count what the view leaves out: ${messageOf(error)}`);
    return null;
  }
}

/** Every committed OCF object, or those of one portal, from one read-only snapshot. */
export async function readSnapshot(client: Pick<ClientBase, 'query'>, portalId?: string): Promise<Snapshot> {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout = '15min'");
  const readOnly = await client.query<{ transaction_read_only: string }>('SHOW transaction_read_only');
  if (readOnly.rows[0]?.transaction_read_only !== 'on') throw new Error('The database session is not read-only');
  const { rows } = await client.query<Row>(
    `SELECT portal_id::text, type, subtype, ocf_data
     FROM latest_ocf_objects
     WHERE ($1::uuid IS NULL OR portal_id = $1::uuid)
     ORDER BY portal_id, type, subtype, ocf_data->>'id'`,
    [portalId ?? null]
  );
  return { books: groupByPortal(rows), syncOff: await countSyncOff(client, portalId) };
}

export async function readDatabase(database: Database, portalId?: string): Promise<Snapshot> {
  const pool = new Pool(buildPoolConfig(resolveDatabaseUrl(database), process.env['POSTGRES_SSL_CA']));
  const client = await pool.connect();
  try {
    return await readSnapshot(client, portalId);
  } finally {
    // Ends the transaction too
    client.release(true);
    await pool.end();
  }
}

/** One book per `*.json` file: an array of its OCF objects. */
export function readBooks(directory: string): SourceBook[] {
  const files = readdirSync(directory).filter((file) => file.endsWith('.json'));
  return files.sort().map((file) => {
    const objects: unknown = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
    if (!Array.isArray(objects)) throw new Error(`${file} is not an array of OCF objects`);
    return { name: path.basename(file, '.json'), objects: objects.map((data: unknown) => ({ data })) };
  });
}
