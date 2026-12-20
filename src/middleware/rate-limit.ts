import type { RequestHandler } from 'express';
import { env } from '../config/env';
import { ErrorCode } from '../config/error-codes';
import { redis } from '../lib/redis';
import { logger } from '../lib/logger';
import { ApiError } from '../lib/http';

/**
 * Fixed-window per-IP rate limit, counted in Redis.
 *
 * INCR and EXPIRE run in one script, so the window opens exactly once and the
 * count is shared by every API instance. Over the limit answers the usual error
 * envelope with 429 RATE_LIMITED and a Retry-After header.
 */
const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return {count, redis.call('TTL', KEYS[1])}
`;

export type RateLimitOptions = {
  /** Separate counters per bucket, for example "general" and "payment". */
  name: string;
  windowSeconds: number;
  max: number;
};

export function createRateLimit(options: RateLimitOptions): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      const key = `ratelimit:${options.name}:${ip}`;
      let result: [number, number];
      try {
        result = (await redis.eval(
          INCREMENT_SCRIPT,
          1,
          key,
          String(options.windowSeconds),
        )) as [number, number];
      } catch (error) {
        // Fail open: an unavailable Redis must not take the whole API down.
        // The missing limit is logged as an error so it is visible in monitoring.
        logger.error(
          { err: error, limiter: options.name, ip },
          'Rate limit store unavailable; allowing request without a rate limit',
        );
        next();
        return;
      }
      const [countRaw, ttlRaw] = result;
      const count = Number(countRaw);
      if (count > options.max) {
        const ttl = Number(ttlRaw);
        const retryAfterSeconds = Math.max(1, ttl > 0 ? ttl : options.windowSeconds);
        res.setHeader('Retry-After', String(retryAfterSeconds));
        next(
          new ApiError(
            429,
            ErrorCode.RATE_LIMITED,
            'Too many requests. Please try again later.',
            { retryAfterSeconds },
          ),
        );
        return;
      }
      next();
    })();
  };
}

/** Limit for every /api/v1 route. */
export const generalRateLimit = createRateLimit({
  name: 'general',
  windowSeconds: env.rateLimit.windowSeconds,
  max: env.rateLimit.max,
});

/** Stricter shared limit for checkout and payment routes. */
export const paymentRateLimit = createRateLimit({
  name: 'payment',
  windowSeconds: env.rateLimit.paymentWindowSeconds,
  max: env.rateLimit.paymentMax,
});
