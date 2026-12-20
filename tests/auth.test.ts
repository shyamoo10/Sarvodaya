import { describe, expect, it, vi } from 'vitest';
import { AccountType } from '@prisma/client';
import { API, TEST_OTP, api, auth, createCustomer, signUpOrLogin } from './helpers';
import { prisma } from '../src/lib/prisma';
import { redis } from '../src/lib/redis';
import { env, isFixedOtpEnabled } from '../src/config/env';
import { logger } from '../src/lib/logger';
import { smsSender } from '../src/modules/auth/sms.provider';

const PHONE = '9876500001';

describe('POST /auth/otp/request', () => {
  it('creates an OTP for a new phone and exposes the development OTP', async () => {
    const response = await api()
      .post(`${API}/auth/otp/request`)
      .send({ phone: '+91 98765 00001', accountType: 'CUSTOMER' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.phone).toBe(PHONE);
    expect(response.body.data).not.toHaveProperty('isNewUser');
    expect(response.body.data.expiresInSeconds).toBe(300);
    expect(response.body.data.devOtp).toBe(TEST_OTP);
    expect(response.headers['x-request-id']).toBeTruthy();

    // Only a keyed hash is stored, never the OTP itself.
    const stored = await redis.get(`otp:${PHONE}`);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain(TEST_OTP);
  });

  it('does not reveal whether a phone already has an account', async () => {
    await createCustomer(PHONE);

    const existing = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });
    const fresh = await api()
      .post(`${API}/auth/otp/request`)
      .send({ phone: '9876500009' });

    expect(existing.status).toBe(200);
    expect(fresh.status).toBe(200);
    expect(Object.keys(existing.body.data).sort()).toEqual(Object.keys(fresh.body.data).sort());
    expect(existing.body.data).not.toHaveProperty('isNewUser');
    expect(fresh.body.data).not.toHaveProperty('isNewUser');
  });

  it('rejects an invalid phone number with a stable validation code', async () => {
    const response = await api().post(`${API}/auth/otp/request`).send({ phone: '12345' });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details[0].field).toBe('phone');
  });

  it('enforces the resend cooldown', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const second = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe('OTP_RESEND_TOO_SOON');
    expect(second.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('rate limits a phone that requests too many OTPs in the window', async () => {
    await redis.set(`otp:req:phone:${PHONE}`, '5');

    const response = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(response.status).toBe(429);
    expect(response.body.error.code).toBe('OTP_RATE_LIMITED');
  });

  it('stops sending OTP SMS when the daily limit is reached and logs a warning', async () => {
    const { dailySmsCounterKey } = await import('../src/modules/auth/otp.store');
    await redis.set(dailySmsCounterKey(), String(env.smsDailyLimit), 'EX', 3600);
    const warn = vi.spyOn(logger, 'warn');

    const response = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(response.status).toBe(429);
    expect(response.body.error.code).toBe('OTP_DAILY_LIMIT_REACHED');
    expect(response.body.error.message).toContain('daily limit');
    expect(response.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalled();
    // No OTP is stored and no SMS is sent once the cap is reached.
    await expect(redis.get(`otp:${PHONE}`)).resolves.toBeNull();
    warn.mockRestore();
  });

  it('logs a warning when daily OTP SMS usage reaches 80% of the limit', async () => {
    const { dailySmsCounterKey } = await import('../src/modules/auth/otp.store');
    const threshold = Math.max(1, Math.ceil(env.smsDailyLimit * 0.8));
    await redis.set(dailySmsCounterKey(), String(threshold - 1), 'EX', 3600);
    const warn = vi.spyOn(logger, 'warn');

    const response = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalled();
    const messages = warn.mock.calls.map((call) => String(call[1]));
    expect(messages.some((message) => message.includes('80%'))).toBe(true);
    warn.mockRestore();
  });

  it('releases the daily SMS slot when the provider call fails', async () => {
    const { dailySmsCounterKey } = await import('../src/modules/auth/otp.store');
    const key = dailySmsCounterKey();
    await redis.set(key, '5', 'EX', 3600);
    const send = vi
      .spyOn(smsSender, 'sendOtp')
      .mockRejectedValueOnce(new Error('SMS provider is down'));

    const response = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(response.status).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);
    // The failed send must not count against the daily limit.
    await expect(redis.get(key)).resolves.toBe('5');
    send.mockRestore();
  });

  it('refuses to send an OTP to a blocked account', async () => {
    await prisma.user.create({
      data: { phone: PHONE, name: 'Blocked User', accountType: 'CUSTOMER', isBlocked: true },
    });

    const response = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('USER_BLOCKED');
  });
});

describe('POST /auth/otp/verify', () => {
  it('signs up a new customer and returns a working token', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, accountType: 'CUSTOMER', name: 'Ramesh Kumar' });

    expect(response.status).toBe(200);
    const { accessToken, tokenType, user, isNewUser } = response.body.data;
    expect(accessToken).toBeTypeOf('string');
    expect(tokenType).toBe('Bearer');
    expect(isNewUser).toBe(true);
    expect(user.accountType).toBe('CUSTOMER');
    expect(user.name).toBe('Ramesh Kumar');
    expect(user.companyName).toBeNull();
    expect(user.gstNumber).toBeNull();

    const me = await api().get(`${API}/auth/me`).set(auth(accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.phone).toBe(PHONE);

    // The OTP is single use.
    const replay = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('OTP_EXPIRED');
  });

  it('signs up a contractor with optional company details', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api().post(`${API}/auth/otp/verify`).send({
      phone: PHONE,
      otp: TEST_OTP,
      accountType: 'CONTRACTOR',
      name: 'Suresh Patil',
      companyName: 'Patil Constructions',
      gstNumber: '27abcde1234f1z5',
    });

    expect(response.status).toBe(200);
    expect(response.body.data.user.accountType).toBe('CONTRACTOR');
    expect(response.body.data.user.companyName).toBe('Patil Constructions');
    expect(response.body.data.user.gstNumber).toBe('27ABCDE1234F1Z5');
  });

  it('requires an account type for a new phone number', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, name: 'Ramesh Kumar' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('ACCOUNT_TYPE_REQUIRED');
  });

  it('never lets a new account be created as ADMIN', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, accountType: 'ADMIN', name: 'Fake Admin' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('ACCOUNT_TYPE_NOT_ALLOWED');
    await expect(prisma.user.count({ where: { phone: PHONE } })).resolves.toBe(0);
  });

  it('requires a name for a new phone number', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, accountType: 'CUSTOMER' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a wrong OTP and lowers the remaining attempts', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: '000000', accountType: 'CUSTOMER', name: 'Ramesh Kumar' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('OTP_INVALID');
    expect(response.body.error.details.remainingAttempts).toBe(4);
  });

  it('locks the OTP after too many wrong attempts', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const wrong = await api()
        .post(`${API}/auth/otp/verify`)
        .send({ phone: PHONE, otp: '000000', accountType: 'CUSTOMER', name: 'Ramesh Kumar' });
      expect(wrong.body.error.code).toBe('OTP_INVALID');
    }

    const finalAttempt = await api().post(`${API}/auth/otp/verify`).send({
      phone: PHONE,
      otp: '000000',
      accountType: 'CUSTOMER',
      name: 'Ramesh Kumar',
    });

    expect(finalAttempt.status).toBe(429);
    expect(finalAttempt.body.error.code).toBe('OTP_MAX_ATTEMPTS');

    // Even the correct OTP no longer works.
    const correctAfterLock = await api().post(`${API}/auth/otp/verify`).send({
      phone: PHONE,
      otp: TEST_OTP,
      accountType: 'CUSTOMER',
      name: 'Ramesh Kumar',
    });
    expect(correctAfterLock.body.error.code).toBe('OTP_EXPIRED');
  });

  it('holds the attempt limit when many wrong guesses arrive at once', async () => {
    await api().post(`${API}/auth/otp/request`).send({ phone: PHONE }).expect(200);

    const guesses = await Promise.all(
      Array.from({ length: 20 }, () =>
        api()
          .post(`${API}/auth/otp/verify`)
          .send({ phone: PHONE, otp: '000000', accountType: 'CUSTOMER', name: 'Ramesh Kumar' }),
      ),
    );

    const codes = guesses.map((guess) => guess.body.error?.code ?? guess.status);
    // Only the first OTP_MAX_ATTEMPTS guesses are evaluated: 4 report a wrong
    // code and the 5th locks the OTP. Every later guess is refused unseen, as
    // locked out (429) or, once the OTP row is gone, as expired (400).
    expect(codes.filter((code) => code === 'OTP_INVALID')).toHaveLength(4);
    const refusedUnseen = codes.filter(
      (code) => code === 'OTP_MAX_ATTEMPTS' || code === 'OTP_EXPIRED',
    );
    expect(refusedUnseen).toHaveLength(16);
    expect(guesses.every((guess) => [400, 429].includes(guess.status))).toBe(true);

    // The stored counter never went above the limit.
    const stored = await redis.get(`otp:${PHONE}`);
    expect(stored).toBeNull();

    // Even the correct code cannot be used after the lock.
    const correct = await api().post(`${API}/auth/otp/verify`).send({
      phone: PHONE,
      otp: TEST_OTP,
      accountType: 'CUSTOMER',
      name: 'Ramesh Kumar',
    });
    expect(correct.body.error.code).toBe('OTP_EXPIRED');
  });

  it('reports an expired (missing) OTP', async () => {
    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, accountType: 'CUSTOMER', name: 'Ramesh Kumar' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('OTP_EXPIRED');
  });

  it('does not accept an OTP issued for another phone number', async () => {
    const otherPhone = '9876500002';
    await api().post(`${API}/auth/otp/request`).send({ phone: otherPhone }).expect(200);

    const response = await api()
      .post(`${API}/auth/otp/verify`)
      .send({ phone: PHONE, otp: TEST_OTP, accountType: 'CUSTOMER', name: 'Ramesh Kumar' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('OTP_EXPIRED');
  });

  it('logs an existing user back in and keeps their account type', async () => {
    await createCustomer(PHONE);

    const { user } = await signUpOrLogin(PHONE, {
      accountType: AccountType.CONTRACTOR,
      name: 'Ignored Name',
    });

    expect(user.accountType).toBe('CUSTOMER');
    expect(user.name).toBe('Ramesh Kumar');
    const stored = await prisma.user.findUniqueOrThrow({ where: { phone: PHONE } });
    expect(stored.lastLoginAt).not.toBeNull();
  });

  it('refuses to log in a blocked account', async () => {
    const user = await createCustomer(PHONE);

    const otpResponse = await api().post(`${API}/auth/otp/request`).send({ phone: PHONE });
    expect(otpResponse.status).toBe(200);

    await prisma.user.update({ where: { id: user.id }, data: { isBlocked: true } });

    const response = await api().post(`${API}/auth/otp/verify`).send({ phone: PHONE, otp: TEST_OTP });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('USER_BLOCKED');
  });
});

describe('GET /auth/me', () => {
  it('requires a bearer token', async () => {
    const response = await api().get(`${API}/auth/me`);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a malformed token', async () => {
    const response = await api().get(`${API}/auth/me`).set(auth('not-a-token'));
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('POST /auth/logout', () => {
  it('revokes every token issued before logout', async () => {
    const first = await signUpOrLogin(PHONE, { accountType: AccountType.CUSTOMER, name: 'Ramesh Kumar' });

    const me = await api().get(`${API}/auth/me`).set(auth(first.token));
    expect(me.status).toBe(200);

    const logout = await api().post(`${API}/auth/logout`).set(auth(first.token));
    expect(logout.status).toBe(200);
    expect(logout.body.data).toEqual({ loggedOut: true });

    // The old token is rejected from now on.
    const afterLogout = await api().get(`${API}/auth/me`).set(auth(first.token));
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.body.error.code).toBe('UNAUTHORIZED');

    const stored = await prisma.user.findUniqueOrThrow({ where: { phone: PHONE } });
    expect(stored.tokenVersion).toBe(1);

    // A fresh login gets a new version and works again. Skip the resend cooldown.
    await redis.del(`otp:cooldown:${PHONE}`);
    const second = await signUpOrLogin(PHONE);
    expect(second.token).not.toBe(first.token);
    const works = await api().get(`${API}/auth/me`).set(auth(second.token));
    expect(works.status).toBe(200);

    // Logging out again revokes the second token too.
    await api().post(`${API}/auth/logout`).set(auth(second.token)).expect(200);
    const revoked = await api().get(`${API}/auth/me`).set(auth(second.token));
    expect(revoked.status).toBe(401);
  });

  it('requires a bearer token', async () => {
    const response = await api().post(`${API}/auth/logout`);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('unknown routes', () => {
  it('returns the error envelope with ROUTE_NOT_FOUND', async () => {
    const response = await api().get(`${API}/does-not-exist`);
    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('fixed OTP safety', () => {
  it('is always disabled in production', () => {
    expect(isFixedOtpEnabled({ nodeEnv: 'production', enabled: true })).toBe(false);
    expect(isFixedOtpEnabled({ nodeEnv: 'development', enabled: true })).toBe(true);
    expect(isFixedOtpEnabled({ nodeEnv: 'test', enabled: false })).toBe(false);
  });
});
