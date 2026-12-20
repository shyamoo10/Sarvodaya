import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSmsSender } from '../src/modules/auth/sms.provider';

afterEach(() => {
  vi.unstubAllGlobals();
});

const stubFetch = (status: number, body: unknown) => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('OTP SMS providers', () => {
  it('sends through MSG91 with the auth key, template and our own OTP', async () => {
    const fetchMock = stubFetch(200, { type: 'success', message: 'OTP sent' });
    const sender = createSmsSender({
      provider: 'MSG91',
      msg91: { authKey: 'msg91-test-key', templateId: 'template-123' },
      twilio: { accountSid: '', authToken: '', fromNumber: '' },
    });

    await sender.sendOtp('9876543210', '123456');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.startsWith('https://control.msg91.com/api/v5/otp?')).toBe(true);
    const query = new URL(url).searchParams;
    expect(query.get('template_id')).toBe('template-123');
    expect(query.get('mobile')).toBe('919876543210');
    expect(query.get('otp')).toBe('123456');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authkey).toBe('msg91-test-key');
  });

  it('throws when MSG91 answers with an error', async () => {
    stubFetch(200, { type: 'error', message: 'Invalid template' });
    const sender = createSmsSender({
      provider: 'MSG91',
      msg91: { authKey: 'msg91-test-key', templateId: 'template-123' },
      twilio: { accountSid: '', authToken: '', fromNumber: '' },
    });

    await expect(sender.sendOtp('9876543210', '123456')).rejects.toThrow(
      /MSG91 rejected the OTP SMS: Invalid template/,
    );
  });

  it('sends through Twilio with basic auth and form fields', async () => {
    const fetchMock = stubFetch(201, { sid: 'SM123', status: 'queued' });
    const sender = createSmsSender({
      provider: 'TWILIO',
      msg91: { authKey: '', templateId: '' },
      twilio: {
        accountSid: 'AC_TEST_ACCOUNT',
        authToken: 'twilio-test-token',
        fromNumber: '+15005550006',
      },
    });

    await sender.sendOtp('9876543210', '123456');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC_TEST_ACCOUNT/Messages.json');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('AC_TEST_ACCOUNT:twilio-test-token').toString('base64')}`,
    );
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const form = init.body as URLSearchParams;
    expect(form.get('To')).toBe('+919876543210');
    expect(form.get('From')).toBe('+15005550006');
    expect(form.get('Body')).toContain('123456');
  });

  it('throws when Twilio rejects the message', async () => {
    stubFetch(401, { message: 'Authenticate' });
    const sender = createSmsSender({
      provider: 'TWILIO',
      msg91: { authKey: '', templateId: '' },
      twilio: {
        accountSid: 'AC_TEST_ACCOUNT',
        authToken: 'wrong-token',
        fromNumber: '+15005550006',
      },
    });

    await expect(sender.sendOtp('9876543210', '123456')).rejects.toThrow(
      /Twilio rejected the OTP SMS: Authenticate/,
    );
  });

  it('logs instead of calling any provider when no provider is configured', async () => {
    const fetchMock = stubFetch(200, {});
    const sender = createSmsSender({
      provider: undefined,
      msg91: { authKey: '', templateId: '' },
      twilio: { accountSid: '', authToken: '', fromNumber: '' },
    });

    await sender.sendOtp('9876543210', '123456');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('production SMS startup guard', () => {
  const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
  const entry = path.resolve(process.cwd(), 'src/index.ts');

  const startServer = (vars: NodeJS.ProcessEnv) => {
    try {
      return {
        failed: false,
        output: execFileSync(process.execPath, [tsxCli, entry], {
          cwd: tmpdir(),
          env: vars,
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 15_000,
        }),
      };
    } catch (error) {
      return {
        failed: true,
        output: `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`,
      };
    }
  };

  it('refuses to start in production with a half-configured MSG91 or Twilio provider', () => {
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://shop.example',
      OTP_SMS_PROVIDER: 'MSG91',
      MSG91_AUTH_KEY: 'test-key',
    };
    delete base.MSG91_TEMPLATE_ID;
    delete base.TWILIO_ACCOUNT_SID;
    delete base.TWILIO_AUTH_TOKEN;
    delete base.TWILIO_FROM_NUMBER;

    // MSG91 named with an auth key but no template id.
    const msg91 = startServer(base);
    expect(msg91.failed).toBe(true);
    expect(msg91.output).toContain('OTP_SMS_PROVIDER');

    // Twilio named with a SID and token but no sender number.
    const twilio = {
      ...base,
      OTP_SMS_PROVIDER: 'TWILIO',
      TWILIO_ACCOUNT_SID: 'AC_TEST',
      TWILIO_AUTH_TOKEN: 'test-token',
    };
    const twilioResult = startServer(twilio);
    expect(twilioResult.failed).toBe(true);
    expect(twilioResult.output).toContain('OTP_SMS_PROVIDER');
  });
});
