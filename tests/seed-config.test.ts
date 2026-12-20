import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('seed admin phone in production', () => {
  it('refuses to seed in production when SEED_ADMIN_PHONE is not set', () => {
    const env = { ...process.env, NODE_ENV: 'production' };
    delete env.SEED_ADMIN_PHONE;

    const seedScript = path.resolve(process.cwd(), 'prisma/seed.ts');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');

    let output = '';
    let failed = false;
    try {
      // Run from an empty directory so the project's .env cannot supply a value.
      execFileSync(process.execPath, [tsxCli, seedScript], {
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
    expect(output).toContain('SEED_ADMIN_PHONE is required');
  });
});
