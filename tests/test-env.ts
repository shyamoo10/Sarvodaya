import 'dotenv/config';

/**
 * Where the test suite connects.
 *
 * The suite empties every table between tests, so it always runs against its own
 * database: the credentials from `.env` are reused (host, port, user, password) and
 * only the database name is forced to `sarvodaya_test`. A copied `.env` therefore
 * needs no edits, and the suite can never point at the development database.
 */
export const TEST_DATABASE_NAME = 'sarvodaya_test';

/** Used when there is no `.env` at all, for example in CI. */
const FALLBACK_TEST_DATABASE_URL =
  'postgresql://sarvodaya:sarvodaya@localhost:5432/sarvodaya_test?schema=public';

/** The database the suite uses for its own Redis keys. */
const FALLBACK_TEST_REDIS_URL = 'redis://localhost:6379/1';

/** `TEST_DATABASE_URL` wins; otherwise `.env`'s DATABASE_URL with the name swapped. */
export function resolveTestDatabaseUrl(): string {
  const explicit = process.env.TEST_DATABASE_URL?.trim();
  if (explicit) return explicit;

  const base = process.env.DATABASE_URL?.trim();
  if (!base) return FALLBACK_TEST_DATABASE_URL;

  return withDatabaseName(base, TEST_DATABASE_NAME);
}

/** `TEST_REDIS_URL` wins, then `REDIS_URL`, then a local throwaway database number. */
export function resolveTestRedisUrl(): string {
  return (
    process.env.TEST_REDIS_URL?.trim() ||
    process.env.REDIS_URL?.trim() ||
    FALLBACK_TEST_REDIS_URL
  );
}

/** Same server and credentials, different database name. */
export function withDatabaseName(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

/** The database name at the end of a connection string, without the query string. */
export function databaseNameFromUrl(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

/**
 * The server's maintenance database. Creating a database needs a connection to an
 * existing one, and `postgres` is the one every PostgreSQL server has.
 */
export function maintenanceDatabaseUrl(url: string): string {
  return withDatabaseName(url, 'postgres');
}

/** Hides the password so connection strings can be printed safely. */
export function redactUrl(url: string): string {
  return url.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');
}
