/**
 * Prepares everything `npm test` needs, so the suite passes on a fresh machine with
 * no manual database setup.
 *
 * Runs automatically before `npm test` (the `pretest` script) and is safe to run
 * again at any time. It:
 *
 *   1. creates the `sarvodaya_test` database when it is missing,
 *   2. applies the migrations to it,
 *   3. checks that Redis answers, because the OTP tests need it.
 *
 * Only the PostgreSQL and Redis servers have to be running already.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import {
  databaseNameFromUrl,
  maintenanceDatabaseUrl,
  redactUrl,
  resolveTestDatabaseUrl,
  resolveTestRedisUrl,
} from '../tests/test-env';

const DATABASE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readDatabaseName(url: string): string {
  const name = databaseNameFromUrl(url);
  if (!DATABASE_NAME_PATTERN.test(name)) {
    throw new Error(
      `Cannot read a database name from ${redactUrl(url)}. ` +
        'Set TEST_DATABASE_URL to a full connection string ending in the test database name.',
    );
  }
  return name;
}

/** Runs a command and fails loudly, so a broken step never looks like a pass. */
function run(command: string, env: NodeJS.ProcessEnv = process.env): void {
  const result = spawnSync(command, { stdio: 'inherit', env, shell: true });
  if (result.status !== 0) {
    throw new Error(`Command failed: ${command}`);
  }
}

function prismaClientIsGenerated(): boolean {
  return existsSync(path.join(process.cwd(), 'node_modules', '.prisma', 'client', 'index.js'));
}

async function ensurePrismaClient(): Promise<void> {
  if (prismaClientIsGenerated()) return;
  console.log('Generating the Prisma client (first run) ...');
  run('npx prisma generate');
}

/** Creates the test database when the server does not have it yet. */
async function ensureDatabaseExists(databaseUrl: string, databaseName: string): Promise<void> {
  const { PrismaClient } = await import('@prisma/client');
  const admin = new PrismaClient({
    datasources: { db: { url: maintenanceDatabaseUrl(databaseUrl) } },
  });

  try {
    const existing = await admin.$queryRawUnsafe<Array<{ one: number }>>(
      'SELECT 1 AS one FROM pg_database WHERE datname = $1',
      databaseName,
    );

    if (existing.length > 0) {
      console.log(`Test database "${databaseName}" already exists.`);
      return;
    }

    // CREATE DATABASE cannot take parameters, so the name is validated above.
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
    console.log(`Created test database "${databaseName}".`);
  } finally {
    await admin.$disconnect();
  }
}

/** Explains the common connection failures in plain words. */
function explainDatabaseError(error: unknown, databaseUrl: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const target = redactUrl(databaseUrl);

  if (message.includes('P1001') || message.includes('ECONNREFUSED')) {
    return (
      `Cannot reach PostgreSQL at ${target}.\n` +
      'Start the PostgreSQL server (or Docker Desktop), then run "npm test" again.'
    );
  }
  if (message.includes('P1010') || message.includes('P1000') || message.includes('28P01')) {
    return (
      `PostgreSQL refused the login in ${target}.\n` +
      'Check the user name and password in your .env file (DATABASE_URL).'
    );
  }
  if (message.includes('P1003')) {
    return (
      `The database in ${target} is missing and could not be created.\n` +
      'The PostgreSQL user needs permission to create databases.'
    );
  }
  if (message.includes('42P04')) {
    return `The database "${databaseNameFromUrl(databaseUrl)}" already exists.`;
  }
  return message;
}

/** The OTP tests talk to Redis directly, so a silent Redis is a hard stop. */
async function ensureRedis(): Promise<void> {
  const redisUrl = resolveTestRedisUrl();
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 3000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  // Without a listener ioredis prints its own stack trace before ours.
  client.on('error', () => undefined);

  try {
    await client.connect();
    await client.ping();
    console.log(`Redis is reachable at ${redactUrl(redisUrl)}.`);
  } catch {
    throw new Error(
      `Cannot reach Redis at ${redactUrl(redisUrl)}.\n` +
        'The OTP tests need it. Start Redis (for example "docker compose up -d redis") ' +
        'or set REDIS_URL in .env.',
    );
  } finally {
    client.disconnect();
  }
}

async function main(): Promise<void> {
  const databaseUrl = resolveTestDatabaseUrl();
  const databaseName = readDatabaseName(databaseUrl);

  console.log(`Preparing the test environment (database "${databaseName}") ...`);

  await ensurePrismaClient();
  await ensureDatabaseExists(databaseUrl, databaseName);
  console.log('Applying migrations to the test database ...');
  run('npx prisma migrate deploy', { ...process.env, DATABASE_URL: databaseUrl });
  await ensureRedis();

  console.log('Test environment ready.');
}

main().catch((error: unknown) => {
  const databaseUrl = resolveTestDatabaseUrl();
  console.error(`\nTest setup failed: ${explainDatabaseError(error, databaseUrl)}\n`);
  process.exit(1);
});
