import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { AccountType } from '@prisma/client';
import { signUpOrLogin } from './helpers';

describe('JWT expiry default', () => {
  it('uses a 7 day lifetime when JWT_EXPIRES_IN is not set', async () => {
    const { token } = await signUpOrLogin('9876500031', {
      accountType: AccountType.CUSTOMER,
      name: 'Default Expiry User',
    });
    const payload = jwt.decode(token) as { iat: number; exp: number };
    expect(payload.exp - payload.iat).toBe(7 * 24 * 60 * 60);
  });

  it('defaults JWT_EXPIRES_IN to 7d in the environment config', () => {
    const env = { ...process.env };
    delete env.JWT_EXPIRES_IN;

    const envModule = path.resolve(process.cwd(), 'src/config/env.ts');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const output = execFileSync(
      process.execPath,
      [
        tsxCli,
        '-e',
        `const { env } = require(${JSON.stringify(envModule)}); console.log(env.jwtExpiresIn, env.jwtExpiresInSeconds)`,
      ],
      { cwd: tmpdir(), env, encoding: 'utf8', stdio: 'pipe' },
    );

    expect(output.trim()).toBe('7d 604800');
  });
});
