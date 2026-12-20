import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertSafeCorsOrigins,
  assertSafeNodeEnv,
  isLocalRuntime,
  isLocalServiceUrl,
} from '../src/config/runtime-guard';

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

  it('refuses a wildcard CORS origin in production at startup', () => {
    expect(() => assertSafeCorsOrigins('production', ['https://shop.example'])).not.toThrow();
    expect(() => assertSafeCorsOrigins('production', ['*'])).toThrow(/CORS_ORIGINS/);
    expect(() => assertSafeCorsOrigins('development', ['*'])).not.toThrow();

    const env = { ...process.env };
    env.NODE_ENV = 'production';
    env.CORS_ORIGINS = '*';
    env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/sarvodaya';
    env.OTP_HASH_SECRET = 'test-otp-hash-secret-that-is-long-enough';

    const envModule = path.resolve(process.cwd(), 'src/config/env.ts');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    let output = '';
    let failed = false;
    try {
      execFileSync(process.execPath, [tsxCli, '-e', `require(${JSON.stringify(envModule)})`], {
        cwd: tmpdir(),
        env,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (error) {
      failed = true;
      output = `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`;
    }
    expect(failed).toBe(true);
    expect(output).toContain('CORS_ORIGINS');
  });

  it('refuses production without an OTP SMS provider, and accepts a configured one', () => {
    const env = { ...process.env };
    env.NODE_ENV = 'production';
    env.CORS_ORIGINS = 'https://shop.example';
    env.DATABASE_URL = 'postgresql://user:pass@db.example.com:5432/sarvodaya';
    env.OTP_HASH_SECRET = 'test-otp-hash-secret-that-is-long-enough';
    delete env.OTP_SMS_PROVIDER;
    delete env.MSG91_AUTH_KEY;
    delete env.MSG91_TEMPLATE_ID;
    delete env.TWILIO_ACCOUNT_SID;
    delete env.TWILIO_AUTH_TOKEN;
    delete env.TWILIO_FROM_NUMBER;

    const envModule = path.resolve(process.cwd(), 'src/config/env.ts');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const run = (vars: NodeJS.ProcessEnv) => {
      try {
        return {
          failed: false,
          output: execFileSync(
            process.execPath,
            [tsxCli, '-e', `const { env } = require(${JSON.stringify(envModule)}); console.log(env.sms.provider, env.sms.isConfigured)`],
            { cwd: tmpdir(), env: vars, encoding: 'utf8', stdio: 'pipe' },
          ),
        };
      } catch (error) {
        return {
          failed: true,
          output: `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`,
        };
      }
    };

    const missing = run(env);
    expect(missing.failed).toBe(true);
    expect(missing.output).toContain('OTP_SMS_PROVIDER');

    const msg91 = run({
      ...env,
      OTP_SMS_PROVIDER: 'MSG91',
      MSG91_AUTH_KEY: 'test-key',
      MSG91_TEMPLATE_ID: 'test-template',
    });
    expect(msg91.failed).toBe(false);
    expect(msg91.output).toContain('MSG91 true');

    // A provider named without its key is still not configured.
    const incomplete = run({ ...env, OTP_SMS_PROVIDER: 'TWILIO' });
    expect(incomplete.failed).toBe(true);
    expect(incomplete.output).toContain('OTP_SMS_PROVIDER');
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

  it('ships the lockfile, uses npm ci, and carries every file the seed imports', () => {
    const dockerfile = readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const [depsStage = '', runtimeStage = ''] = dockerfile.split('AS runtime');

    expect(depsStage).toMatch(/COPY package\.json package-lock\.json/);
    expect(depsStage).toMatch(/RUN npm ci/);

    // Every local module the seed script imports must exist in the runtime image.
    const runtimeSources: string[] = [];
    for (const line of runtimeStage.split('\n')) {
      const fromBuild = /^COPY --from=build \/app\/(\S+) \.\/(\S+)$/.exec(line.trim());
      const fromContext = /^COPY (\S+) \.\/(\S+)$/.exec(line.trim());
      if (fromBuild) runtimeSources.push(fromBuild[1]!);
      if (fromContext) runtimeSources.push(fromContext[1]!);
    }

    const seen = new Set<string>();
    const pending = ['prisma/seed.ts'];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const dir = path.dirname(file);
      for (const match of source.matchAll(/from ['"](\.[^'"]+)['"]/g)) {
        const imported = path.posix.normalize(path.posix.join(dir, match[1]!));
        const candidates = [`${imported}.ts`, `${imported}/index.ts`, imported];
        const resolved = candidates.find((candidate) =>
          existsSync(path.resolve(process.cwd(), candidate)),
        );
        expect(resolved, `${file} imports ${match[1]}`).toBeTruthy();
        pending.push(resolved!);
      }
    }

    for (const file of seen) {
      const covered = runtimeSources.some(
        (src) => file === src || file.startsWith(`${src}/`),
      );
      expect(covered, `${file} must be copied into the runtime stage`).toBe(true);
    }
  });

  it('treats Compose service names and loopback addresses as local', () => {
    expect(isLocalServiceUrl('postgresql://u:p@postgres:5432/db')).toBe(true);
    expect(isLocalServiceUrl('redis://redis:6379')).toBe(true);
    expect(isLocalServiceUrl('redis://127.0.0.1:6379')).toBe(true);
    expect(isLocalServiceUrl('postgresql://u:p@10.0.0.5:5432/db')).toBe(false);
    expect(isLocalServiceUrl('not a url')).toBe(false);
  });
});

describe('CI checks', () => {
  it('audits production dependencies for high or critical advisories', () => {
    const ci = readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('npm audit --omit=dev --audit-level=high');
  });
});
