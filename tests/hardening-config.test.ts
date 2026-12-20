import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSafeNodeEnv, isLocalRuntime, isLocalServiceUrl } from '../src/config/runtime-guard';

describe('NODE_ENV safety', () => {
  it('requires NODE_ENV to be set explicitly', () => {
    // Importing the environment module without NODE_ENV must fail, never fall
    // back to development mode (where the fixed OTP works).
    const env = { ...process.env };
    delete env.NODE_ENV;
    env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/sarvodaya';
    env.OTP_HASH_SECRET = 'test-otp-hash-secret-that-is-long-enough';

    const envModule = path.resolve(process.cwd(), 'src/config/env.ts');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');

    let output = '';
    let failed = false;
    try {
      // Run from an empty directory so the project's .env cannot supply a value.
      execFileSync(
        process.execPath,
        [tsxCli, '-e', `require(${JSON.stringify(envModule)})`],
        { cwd: tmpdir(), env, encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (error) {
      failed = true;
      const stdout = (error as { stdout?: string }).stdout ?? '';
      const stderr = (error as { stderr?: string }).stderr ?? '';
      output = `${stdout}\n${stderr}`;
    }

    expect(failed).toBe(true);
    expect(output).toContain('NODE_ENV');
  });

  it('allows production anywhere, including a hosted server', () => {
    expect(
      assertSafeNodeEnv({
        nodeEnv: 'production',
        databaseUrl: 'postgresql://user:pass@db.example.com:5432/sarvodaya',
        redisUrl: 'rediss://redis.example.com:6379',
        hostingEnv: { RENDER: 'true' },
      }),
    ).toContain('production');
  });

  it('allows development only on a local machine', () => {
    const local = {
      nodeEnv: 'development',
      databaseUrl: 'postgresql://sarvodaya:sarvodaya@localhost:5432/sarvodaya',
      redisUrl: 'redis://localhost:6379',
      hostingEnv: {},
    };
    expect(isLocalRuntime(local)).toBe(true);
    expect(assertSafeNodeEnv(local)).toContain('local');

    // A remote database means this is not a local run.
    expect(
      isLocalRuntime({ ...local, databaseUrl: 'postgresql://user:pass@db.example.com:5432/sarvodaya' }),
    ).toBe(false);
    expect(() =>
      assertSafeNodeEnv({
        ...local,
        databaseUrl: 'postgresql://user:pass@db.example.com:5432/sarvodaya',
      }),
    ).toThrow(/NODE_ENV="development"/);

    // A hosting platform marker is enough to refuse, even with local services.
    expect(() => assertSafeNodeEnv({ ...local, hostingEnv: { FLY_APP_NAME: 'sarvodaya' } })).toThrow(
      /Refusing to start/,
    );
  });

  it('treats Compose service names and loopback addresses as local', () => {
    expect(isLocalServiceUrl('postgresql://u:p@postgres:5432/db')).toBe(true);
    expect(isLocalServiceUrl('redis://redis:6379')).toBe(true);
    expect(isLocalServiceUrl('redis://127.0.0.1:6379')).toBe(true);
    expect(isLocalServiceUrl('postgresql://u:p@10.0.0.5:5432/db')).toBe(false);
    expect(isLocalServiceUrl('not a url')).toBe(false);
  });
});
