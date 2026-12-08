#!/usr/bin/env node
/**
 * Local stand-in for the Razorpay REST API, for demonstrations only.
 *
 * The real online-payment flow needs a Razorpay account, KYC and live/test keys.
 * With no keys the backend (correctly) answers PAYMENT_NOT_CONFIGURED. This tiny
 * server lets you show the whole flow on a laptop instead:
 *
 *   1. the API calls POST /v1/orders with its key pair, exactly as it would call
 *      Razorpay, and gets a provider order id back;
 *   2. POST /mock/pay pretends the customer finished the Razorpay checkout and
 *      returns a payment id with the HMAC signature that Razorpay's checkout would
 *      hand to the app;
 *   3. the app sends that to POST /api/v1/payments/razorpay/verify, and the API
 *      verifies it with the same secret before marking the order paid.
 *
 * It does not move money and must never be used outside a local demo. The backend
 * does not need any code change: RAZORPAY_BASE_URL points at this server.
 *
 * Run:  RAZORPAY_KEY_SECRET=demo_secret node demo/mock-razorpay.mjs
 * Then: RAZORPAY_KEY_ID=rzp_test_demo RAZORPAY_KEY_SECRET=demo_secret \
 *       RAZORPAY_WEBHOOK_SECRET=demo_webhook_secret \
 *       RAZORPAY_BASE_URL=http://127.0.0.1:4010 npm run dev
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_RAZORPAY_PORT ?? 4010);
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET ?? 'demo_secret';
const orders = new Map();
const payments = new Map();

const sign = (payload) => createHmac('sha256', KEY_SECRET).update(payload).digest('hex');

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return { raw, body: raw ? JSON.parse(raw) : {} };
  } catch {
    return { raw, body: null };
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

  // The same endpoint the backend calls to start a payment.
  if (req.method === 'POST' && url.pathname === '/v1/orders') {
    if (!req.headers.authorization?.startsWith('Basic ')) {
      json(res, 401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
      return;
    }
    const { body } = await readJsonBody(req);
    if (!body || typeof body.amount !== 'number') {
      json(res, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'amount is required' } });
      return;
    }
    const id = `order_mock_${randomBytes(8).toString('hex')}`;
    const order = {
      id,
      entity: 'order',
      amount: body.amount,
      amount_paid: 0,
      amount_due: body.amount,
      currency: body.currency ?? 'INR',
      receipt: body.receipt ?? null,
      status: 'created',
      notes: body.notes ?? {},
      created_at: Math.floor(Date.now() / 1000),
    };
    orders.set(id, order);
    console.log(`[mock-razorpay] created ${id} for ${body.amount} paise`);
    json(res, 200, order);
    return;
  }

  // Pretends the customer completed checkout in the Razorpay sheet.
  if (req.method === 'POST' && url.pathname === '/mock/pay') {
    const { body } = await readJsonBody(req);
    const orderId = body?.razorpayOrderId;
    const order = orders.get(orderId);
    if (!order) {
      json(res, 404, { error: 'unknown razorpay order id' });
      return;
    }
    const paymentId = `pay_mock_${randomBytes(8).toString('hex')}`;
    const signature = sign(`${orderId}|${paymentId}`);
    payments.set(paymentId, {
      id: paymentId,
      entity: 'payment',
      order_id: orderId,
      amount: order.amount,
      currency: order.currency,
      status: 'captured',
      method: 'upi',
      captured: true,
    });
    console.log(`[mock-razorpay] paid ${orderId} as ${paymentId}`);
    json(res, 200, {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      amount: order.amount,
    });
    return;
  }

  // The server reads a payment back before marking it paid, so the mock has to
  // answer that lookup too, with the captured payment it just invented.
  if (req.method === 'GET' && url.pathname.startsWith('/v1/payments/')) {
    if (!req.headers.authorization?.startsWith('Basic ')) {
      json(res, 401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
      return;
    }
    const paymentId = decodeURIComponent(url.pathname.slice('/v1/payments/'.length));
    const payment = payments.get(paymentId);
    if (!payment) {
      json(res, 404, { error: { code: 'BAD_REQUEST_ERROR', description: 'Payment not found' } });
      return;
    }
    json(res, 200, payment);
    return;
  }

  // Signs an arbitrary webhook body, so a demo can replay what Razorpay posts.
  if (req.method === 'POST' && url.pathname === '/mock/sign-webhook') {
    const { raw } = await readJsonBody(req);
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? 'demo_webhook_secret';
    const signature = createHmac('sha256', secret).update(raw).digest('hex');
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(signature) });
    res.end(signature);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, { status: 'ok', orders: orders.size });
    return;
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-razorpay] listening on http://127.0.0.1:${PORT} (demo only, no real money)`);
});
