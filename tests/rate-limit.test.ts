import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env';
import { createRateLimit } from '../src/middleware/rate-limit';
import { logger } from '../src/lib/logger';
import { redis } from '../src/lib/redis';
import { app, API, auth } from './helpers';
import { readyBuyer } from './order-helpers';

const errorEnvelope: ErrorRequestHandler = (err, _req, res, _next) => {
  res.status(err.statusCode ?? 500).json({
    success: false,
    error: { code: err.code ?? 'INTERNAL_ERROR', details: err.details },
  });
};

describe('rate limits', () => {
  it('allows requests up to the limit, then answers 429 RATE_LIMITED', async () => {
    const testApp = express();
    testApp.set('trust proxy', 1);
    testApp.use(createRateLimit({ name: 'unit-test', windowSeconds: 60, max: 2 }));
    testApp.get('/ping', (_req, res) => {
      res.json({ ok: true });
    });
    testApp.use(errorEnvelope);

    const first = await request(testApp).get('/ping');
    const second = await request(testApp).get('/ping');
    const third = await request(testApp).get('/ping');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect(third.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('fails open and logs an error when Redis is unavailable', async () => {
    const testApp = express();
    testApp.set('trust proxy', 1);
    testApp.use(createRateLimit({ name: 'fail-open-test', windowSeconds: 60, max: 1 }));
    testApp.get('/ping', (_req, res) => {
      res.json({ ok: true });
    });
    testApp.use(errorEnvelope);

    const evalSpy = vi
      .spyOn(redis, 'eval')
      .mockRejectedValueOnce(new Error('Redis connection refused'));
    const errorSpy = vi.spyOn(logger, 'error');

    const response = await request(testApp).get('/ping');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
    const [context, message] = errorSpy.mock.calls[0] as [Record<string, unknown>, string];
    expect(context.limiter).toBe('fail-open-test');
    expect(String(context.err)).toContain('Redis connection refused');
    expect(message).toContain('Rate limit store unavailable');

    evalSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('limits all /api/v1 routes per IP with the general limit', async () => {
    const limit = env.rateLimit.max;

    for (let i = 0; i < limit; i += 1) {
      const response = await request(app).get(`${API}/categories`);
      expect(response.status).not.toBe(429);
    }

    const blocked = await request(app).get(`${API}/categories`);
    expect(blocked.status).toBe(429);
    expect(blocked.body.success).toBe(false);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });

  it('uses a stricter shared bucket for payment routes', async () => {
    const limit = env.rateLimit.paymentMax;
    expect(limit).toBeLessThan(env.rateLimit.max);

    for (let i = 0; i < limit; i += 1) {
      const response = await request(app).post(`${API}/payments/razorpay/verify`).send({});
      expect(response.status).not.toBe(429);
    }

    const blocked = await request(app).post(`${API}/payments/razorpay/verify`).send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');

    // Checkout shares the same stricter bucket.
    const { token } = await readyBuyer({ quantity: 1 });
    const checkout = await request(app).post(`${API}/orders`).set(auth(token)).send({});
    expect(checkout.status).toBe(429);
    expect(checkout.body.error.code).toBe('RATE_LIMITED');
  });

  it('uses the stricter bucket for checkout on its own', async () => {
    const { token } = await readyBuyer({ quantity: 1 });
    const limit = env.rateLimit.paymentMax;

    for (let i = 0; i < limit; i += 1) {
      const response = await request(app).post(`${API}/orders`).set(auth(token)).send({});
      expect(response.status).not.toBe(429);
    }

    const blocked = await request(app).post(`${API}/orders`).set(auth(token)).send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });
});
