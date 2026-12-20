import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach } from 'vitest';
import { resolveTestDatabaseUrl, resolveTestRedisUrl } from './test-env';

// These defaults exist so `npm test` works on a fresh machine and in CI.
// Real secrets are never committed: CI sets its own throwaway values.
process.env.NODE_ENV = 'test';
// The suite empties every table before each test, so the credentials from .env are
// reused with the database name forced to sarvodaya_test: it can never touch the
// development data. scripts/prepare-test-db.ts creates that database on first run.
process.env.DATABASE_URL = resolveTestDatabaseUrl();
process.env.REDIS_URL = resolveTestRedisUrl();
process.env.JWT_SECRET ??= 'test-jwt-secret-that-is-long-enough-1234';
// Use the built-in default so the tests check it, never a value from .env.
delete process.env.JWT_EXPIRES_IN;
process.env.OTP_HASH_SECRET ??= 'test-otp-hash-secret-that-is-long-enough';
process.env.CORS_ORIGINS ??= 'http://localhost:5173';
process.env.DEV_FIXED_OTP ??= '123456';
process.env.DEV_FIXED_OTP_ENABLED ??= 'true';
process.env.LOG_LEVEL ??= 'silent';
// Throwaway Razorpay values: they only exist so the signature checks can be
// exercised without real money. They are forced, not defaulted, so real keys
// in a local .env can never reach the test run. No network call is made.
process.env.RAZORPAY_KEY_ID = 'rzp_test_sarvodaya';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-key-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';

if (!existsSync(path.resolve(process.cwd(), 'docs/openapi.yaml'))) {
  throw new Error('docs/openapi.yaml is missing: the API serves it at /docs.');
}

beforeEach(async () => {
  const { prisma } = await import('../src/lib/prisma');
  const { redis } = await import('../src/lib/redis');
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "AuditLog", "Invoice", "Notification", "DeviceToken", "Payment", "OrderStatusHistory", "OrderItem", "Order", "CreditTerms", "Counter", "CartItem", "Cart", "ContractorPrice", "BulkDiscount", "ContractorRule", "DistanceSlab", "ServiceablePincode", "ShopSettings", "Address", "ProjectSite", "Product", "Category", "User" RESTART IDENTITY CASCADE',
  );
  await redis.flushdb();
});

afterAll(async () => {
  const { prisma } = await import('../src/lib/prisma');
  const { redis } = await import('../src/lib/redis');
  // The audit log is written after the response is sent; give those last writes a
  // moment so the connection is not closed underneath them.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await prisma.$disconnect();
  redis.disconnect();
});
