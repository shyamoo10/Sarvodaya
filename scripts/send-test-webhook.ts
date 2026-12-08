/**
 * Sends a Razorpay-shaped webhook to the local API, signed with the same secret
 * the API expects. Useful for a local demo: Razorpay itself cannot reach
 * `localhost`, so this stands in for the real delivery.
 *
 *   npx tsx scripts/send-test-webhook.ts \
 *     --event payment.captured \
 *     --orderId order_test_123 \
 *     --paymentId pay_test_123 \
 *     --amount 23700
 *
 * The signature is HMAC-SHA256 of the exact raw body, sent in the
 * `x-razorpay-signature` header, exactly like Razorpay does it. The body is sent
 * as a string so the bytes that are signed are the bytes that are posted.
 */
import 'dotenv/config';
import { createHmac } from 'node:crypto';

const DEFAULT_URL = 'http://localhost:3000/api/v1/payments/razorpay/webhook';

const USAGE = `Usage:
  npx tsx scripts/send-test-webhook.ts --event <name> --orderId <razorpayOrderId> \\
    --paymentId <razorpayPaymentId> --amount <paise> [--url <webhook url>]

Examples:
  # Money captured, amount matches the stored payment -> the order becomes PAID
  npm run webhook:captured -- --orderId order_test_123 --paymentId pay_test_123 --amount 23700

  # A failed payment -> acknowledged, ignored, the order stays PENDING
  npm run webhook:failed -- --orderId order_test_123 --paymentId pay_test_123 --amount 23700

  # A capture for the wrong amount -> acknowledged, ignored, the order stays PENDING
  npm run webhook:wrong-amount -- --orderId order_test_123 --paymentId pay_test_123 --amount 100

The webhook secret comes from RAZORPAY_WEBHOOK_SECRET in .env (or the shell).`;

type Options = {
  event: string;
  orderId: string;
  paymentId: string;
  amountPaise: number;
  url: string;
};

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options | { help: true } {
  const values = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--help' || token === '-h') return { help: true };
    if (!token.startsWith('--')) fail(`Unexpected argument "${token}"`);

    const [rawName, inlineValue] = token.slice(2).split('=', 2);
    const name = rawName ?? '';
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue === undefined) index += 1;
    if (!value) fail(`Missing value for --${name}`);
    values.set(name, value);
  }

  const event = values.get('event')?.trim();
  const orderId = values.get('orderId')?.trim();
  const paymentId = values.get('paymentId')?.trim();
  const rawAmount = values.get('amount')?.trim();

  if (!event) fail('--event is required (for example payment.captured)');
  if (!orderId) fail('--orderId is required: the Razorpay order id from the payment intent');
  if (!paymentId) fail('--paymentId is required: the Razorpay payment id');
  if (!rawAmount) fail('--amount is required: the amount in paise, for example 23700');

  const amountPaise = Number(rawAmount);
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    fail(`--amount must be a whole number of paise, received "${rawAmount}"`);
  }

  return {
    event,
    orderId,
    paymentId,
    amountPaise,
    url: values.get('url') ?? DEFAULT_URL,
  };
}

/** Builds the parts of a Razorpay webhook that the API reads. */
function buildPayload(options: Options): Record<string, unknown> {
  const eventParts = options.event.split('.');
  const action = eventParts[eventParts.length - 1] ?? 'unknown';
  const family = eventParts[0] ?? '';

  const paymentStatus = action === 'captured' ? 'captured' : action;
  const paymentEntity = {
    id: options.paymentId,
    entity: 'payment',
    amount: options.amountPaise,
    currency: 'INR',
    status: paymentStatus,
    order_id: options.orderId,
    method: 'upi',
  };

  const payload: Record<string, unknown> = { payment: { entity: paymentEntity } };

  if (family === 'order') {
    payload.order = {
      entity: {
        id: options.orderId,
        entity: 'order',
        amount: options.amountPaise,
        amount_paid: options.amountPaise,
        currency: 'INR',
        status: action,
        receipt: null,
      },
    };
  }

  return {
    entity: 'event',
    account_id: 'acc_local_demo',
    event: options.event,
    contains: [family],
    payload,
    created_at: Math.floor(Date.now() / 1000),
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if ('help' in parsed) {
    console.log(USAGE);
    return;
  }
  const options = parsed;

  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    console.error(
      'RAZORPAY_WEBHOOK_SECRET is not set. Add it to .env (the same value the API uses).',
    );
    process.exit(1);
  }

  const rawBody = JSON.stringify(buildPayload(options));
  const signature = createHmac('sha256', secret).update(rawBody).digest('hex');

  console.log(`-> ${options.event}  order=${options.orderId}  payment=${options.paymentId}  amount=${options.amountPaise} paise`);
  console.log(`-> POST ${options.url}`);

  let response: Response;
  try {
    response = await fetch(options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': signature,
      },
      body: rawBody,
    });
  } catch (error) {
    console.error(
      `Could not reach ${options.url}. Is the API running (npm run dev)?\n${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exit(1);
  }

  const text = await response.text();
  console.log(`<- ${response.status} ${response.statusText}`);
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }

  if (!response.ok) process.exit(1);
}

void main();
