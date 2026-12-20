import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from './helpers';

describe('CSP headers', () => {
  it('sets a Content-Security-Policy on API and health responses', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.headers['content-security-policy']).toContain("default-src 'self'");

    const api = await request(app).get('/api/v1/categories');
    expect(api.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('removes CSP only for the docs routes', async () => {
    const docs = await request(app).get('/docs/openapi.yaml');
    expect(docs.status).toBe(200);
    expect(docs.headers['content-security-policy']).toBeUndefined();

    const other = await request(app).get('/health');
    expect(other.headers['content-security-policy']).toBeDefined();
    // Other helmet headers are still present on docs responses.
    expect(docs.headers['x-content-type-options']).toBe('nosniff');
  });

  it('removes CSP for /demo in non-production while API routes keep it', async () => {
    // In non-production (development and test) the demo page is mounted and
    // loads inline script/style plus the external Razorpay checkout.js.
    const demo = await request(app).get('/demo');
    expect(demo.status).toBe(200);
    expect(demo.headers['content-security-policy']).toBeUndefined();
    expect(demo.headers['x-content-type-options']).toBe('nosniff');

    const api = await request(app).get('/api/v1/categories');
    expect(api.headers['content-security-policy']).toContain("default-src 'self'");

    const health = await request(app).get('/health');
    expect(health.headers['content-security-policy']).toContain("default-src 'self'");
  });
});

describe('DOCS_ENABLED', () => {
  const envModule = path.resolve(process.cwd(), 'src/config/env.ts');
  const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');

  const run = (vars: NodeJS.ProcessEnv) => {
    try {
      return {
        failed: false,
        output: execFileSync(
          process.execPath,
          [tsxCli, '-e', `const { env } = require(${JSON.stringify(envModule)}); console.log(String(env.docsEnabled))`],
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

  it('serves docs by default outside production, and in production only with DOCS_ENABLED=true', () => {
    const base = { ...process.env };
    delete base.DOCS_ENABLED;

    const dev = run({ ...base, NODE_ENV: 'development' });
    expect(dev.failed).toBe(false);
    expect(dev.output.trim()).toBe('true');

    const prod = {
      ...base,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://shop.example',
      DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/sarvodaya',
      OTP_HASH_SECRET: 'test-otp-hash-secret-that-is-long-enough',
      OTP_SMS_PROVIDER: 'MSG91',
      MSG91_AUTH_KEY: 'test-key',
      MSG91_TEMPLATE_ID: 'test-template',
    };

    const prodDefault = run(prod);
    expect(prodDefault.failed).toBe(false);
    expect(prodDefault.output.trim()).toBe('false');

    const prodEnabled = run({ ...prod, DOCS_ENABLED: 'true' });
    expect(prodEnabled.failed).toBe(false);
    expect(prodEnabled.output.trim()).toBe('true');
  });
});
