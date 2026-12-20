import { env } from '../../config/env';
import { logger } from '../../lib/logger';

/**
 * Pluggable SMS delivery for login OTPs.
 *
 * OTP_SMS_PROVIDER selects the real sender:
 *   - MSG91:  MSG91_AUTH_KEY + MSG91_TEMPLATE_ID (a DLT-approved OTP template)
 *   - TWILIO: TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM_NUMBER
 *
 * With no provider configured the OTP is logged (development and test only).
 * Production refuses to start without a configured provider (see env.ts).
 */
export interface SmsSender {
  sendOtp(phone: string, otp: string): Promise<void>;
}

export type SmsSenderConfig = {
  provider?: 'MSG91' | 'TWILIO';
  msg91: { authKey: string; templateId: string };
  twilio: { accountSid: string; authToken: string; fromNumber: string };
};

class LoggingSmsSender implements SmsSender {
  async sendOtp(phone: string, otp: string): Promise<void> {
    if (env.isProduction) {
      logger.warn(
        { phone },
        'No SMS provider configured: OTP was generated but not delivered.',
      );
      return;
    }
    logger.info({ phone, otp }, `[stub sms] OTP for ${phone} is ${otp}`);
  }
}

/**
 * MSG91 SendOTP v5. The server already generates and stores the code, so the
 * code is passed to MSG91 instead of letting MSG91 create its own.
 * Docs: https://docs.msg91.com/otp/sendotp
 */
class Msg91SmsSender implements SmsSender {
  constructor(private readonly config: { authKey: string; templateId: string }) {}

  async sendOtp(phone: string, otp: string): Promise<void> {
    const query = new URLSearchParams({
      template_id: this.config.templateId,
      mobile: `91${phone}`,
      otp,
    });
    const response = await fetch(`https://control.msg91.com/api/v5/otp?${query.toString()}`, {
      method: 'POST',
      headers: {
        authkey: this.config.authKey,
        'Content-Type': 'application/json',
      },
    });
    const result = (await response.json().catch(() => null)) as {
      type?: string;
      message?: string;
    } | null;
    if (!response.ok || result?.type === 'error') {
      throw new Error(
        `MSG91 rejected the OTP SMS: ${result?.message ?? `HTTP ${response.status}`}`,
      );
    }
  }
}

/**
 * Twilio Messages API. Basic auth uses the account SID (username) and auth
 * token (password); the sender and recipient are in E.164 format.
 * Docs: https://www.twilio.com/docs/messaging/api/message-resource
 */
class TwilioSmsSender implements SmsSender {
  constructor(
    private readonly config: { accountSid: string; authToken: string; fromNumber: string },
  ) {}

  async sendOtp(phone: string, otp: string): Promise<void> {
    const body = new URLSearchParams({
      To: `+91${phone}`,
      From: this.config.fromNumber,
      Body: `Your Sarvodaya verification code is ${otp}. Do not share it with anyone.`,
    });
    const authorization = Buffer.from(
      `${this.config.accountSid}:${this.config.authToken}`,
    ).toString('base64');
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authorization}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      },
    );
    if (!response.ok) {
      const result = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new Error(
        `Twilio rejected the OTP SMS: ${result?.message ?? `HTTP ${response.status}`}`,
      );
    }
  }
}

/** Builds the selected sender; an incomplete configuration falls back to logging. */
export function createSmsSender(config: SmsSenderConfig): SmsSender {
  if (config.provider === 'MSG91' && config.msg91.authKey && config.msg91.templateId) {
    return new Msg91SmsSender(config.msg91);
  }
  if (
    config.provider === 'TWILIO' &&
    config.twilio.accountSid &&
    config.twilio.authToken &&
    config.twilio.fromNumber
  ) {
    return new TwilioSmsSender(config.twilio);
  }
  return new LoggingSmsSender();
}

export const smsSender: SmsSender = createSmsSender({
  provider: env.sms.provider,
  msg91: env.sms.msg91,
  twilio: env.sms.twilio,
});
