import { randomUUID } from 'node:crypto';
import type { AccountType } from '@prisma/client';
import { env } from '../../config/env';
import { redis } from '../../lib/redis';
import { generateOtp, hashOtp, safeCompare } from '../../lib/otp';

const OTP_KEY = (phone: string) => `otp:${phone}`;
const COOLDOWN_KEY = (phone: string) => `otp:cooldown:${phone}`;

/**
 * Atomically claims one attempt on the stored OTP.
 *
 * Reading the record, checking the limit and writing the new attempt count
 * happen in one Redis script, so simultaneous guesses can never all read the
 * same count and slip past the limit. Returns "missing" when there is no OTP,
 * "blocked" when the limit is already reached, or the stored hash and the
 * attempt number this guess just claimed.
 */
const CLAIM_ATTEMPT_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return {'missing'}
end
local record = cjson.decode(raw)
local attempts = tonumber(record['attempts']) or 0
local maxAttempts = tonumber(ARGV[1])
if attempts >= maxAttempts then
  redis.call('DEL', KEYS[1], KEYS[2])
  return {'blocked'}
end
attempts = attempts + 1
record['attempts'] = attempts
local ttl = redis.call('TTL', KEYS[1])
local encoded = cjson.encode(record)
if ttl > 0 then
  redis.call('SET', KEYS[1], encoded, 'EX', ttl)
else
  redis.call('SET', KEYS[1], encoded)
end
return {tostring(record['hash']), tostring(attempts)}
`;
const PHONE_COUNTER_KEY = (phone: string) => `otp:req:phone:${phone}`;
const IP_COUNTER_KEY = (ip: string) => `otp:req:ip:${ip}`;

/** Global daily SMS counter, keyed by the UTC date (YYYY-MM-DD). */
export function dailySmsCounterKey(now: Date = new Date()): string {
  return `otp:sms:daily:${now.toISOString().slice(0, 10)}`;
}

/** Seconds left until the daily SMS quota resets at the next UTC midnight. */
export function secondsUntilDailyReset(now: Date = new Date()): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

const CLAIM_DAILY_SMS_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

const RELEASE_DAILY_SMS_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

export type StoredOtp = {
  otpRequestId: string;
  hash: string;
  attempts: number;
  createdAt: string;
  accountTypeHint: AccountType | null;
};

export const otpStore = {
  async read(phone: string): Promise<StoredOtp | null> {
    const raw = await redis.get(OTP_KEY(phone));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredOtp;
    } catch {
      return null;
    }
  },

  async write(phone: string, record: StoredOtp, ttlSeconds: number): Promise<void> {
    await redis.set(OTP_KEY(phone), JSON.stringify(record), 'EX', ttlSeconds);
  },

  async remove(phone: string): Promise<void> {
    await redis.del(OTP_KEY(phone), COOLDOWN_KEY(phone));
  },

  async cooldownRemainingSeconds(phone: string): Promise<number> {
    const ttl = await redis.pttl(COOLDOWN_KEY(phone));
    return ttl > 0 ? Math.ceil(ttl / 1000) : 0;
  },

  async startCooldown(phone: string, seconds: number): Promise<void> {
    if (seconds > 0) {
      await redis.set(COOLDOWN_KEY(phone), '1', 'EX', seconds);
    }
  },

  /** Fixed-window counter. Returns the count after incrementing. */
  async countRequest(key: string, windowSeconds: number): Promise<number> {
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, windowSeconds);
    }
    return count;
  },

  /** Claims one OTP SMS send from today's global quota and returns the count. */
  async claimDailySmsSlot(now: Date = new Date()): Promise<number> {
    const count = await redis.eval(
      CLAIM_DAILY_SMS_SCRIPT,
      1,
      dailySmsCounterKey(now),
      String(secondsUntilDailyReset(now)),
    );
    return Number(count);
  },

  /** Gives back a claimed slot when the provider call failed and no SMS was sent. */
  async releaseDailySmsSlot(now: Date = new Date()): Promise<void> {
    await redis.eval(RELEASE_DAILY_SMS_SCRIPT, 1, dailySmsCounterKey(now));
  },

  counterKeys: { phone: PHONE_COUNTER_KEY, ip: IP_COUNTER_KEY },
};

export type OtpDelivery = { otp: string; otpRequestId: string; expiresAt: Date };

/**
 * Creates (or replaces) the active OTP for a phone number.
 * In development and test environments the configured fixed OTP is used so the
 * frontend developer never needs an SMS; in production a random code is used.
 */
export async function createOtp(phone: string, accountTypeHint: AccountType | null): Promise<OtpDelivery> {
  const otp = env.otp.fixedOtpEnabled ? env.otp.devFixedOtp : generateOtp(env.otp.length);
  const otpRequestId = randomUUID();
  const now = new Date();

  await otpStore.write(
    phone,
    {
      otpRequestId,
      hash: hashOtp(phone, otp, env.otpHashSecret),
      attempts: 0,
      createdAt: now.toISOString(),
      accountTypeHint,
    },
    env.otp.ttlSeconds,
  );

  return {
    otp,
    otpRequestId,
    expiresAt: new Date(now.getTime() + env.otp.ttlSeconds * 1000),
  };
}

export async function checkOtp(
  phone: string,
  otp: string,
): Promise<{ status: 'ok' } | { status: 'invalid'; remainingAttempts: number } | { status: 'missing' } | { status: 'blocked' }> {
  // Claim one attempt atomically before comparing. Only the first
  // OTP_MAX_ATTEMPTS guesses get an attempt number; later guesses are blocked
  // without their code being evaluated.
  const claimed = (await redis.eval(
    CLAIM_ATTEMPT_SCRIPT,
    2,
    OTP_KEY(phone),
    COOLDOWN_KEY(phone),
    String(env.otp.maxAttempts),
  )) as string[];

  if (claimed[0] === 'missing') return { status: 'missing' };
  if (claimed[0] === 'blocked') return { status: 'blocked' };

  const storedHash = claimed[0] ?? '';
  const attempts = Number(claimed[1] ?? env.otp.maxAttempts);
  const expected = hashOtp(phone, otp, env.otpHashSecret);
  if (!safeCompare(expected, storedHash)) {
    const remainingAttempts = Math.max(0, env.otp.maxAttempts - attempts);
    if (remainingAttempts === 0) {
      await otpStore.remove(phone);
      return { status: 'blocked' };
    }
    return { status: 'invalid', remainingAttempts };
  }

  return { status: 'ok' };
}
