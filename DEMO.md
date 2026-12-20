# Sarvodaya backend — local demo runbook

A laptop demo of the real API: real PostgreSQL, real Redis, real HTTP. Payments run in
**Razorpay test mode**, so no money moves. Nothing here is deployed and nothing is pushed.

---

## 0. Why not `docker compose up` for the API

`docker-compose.yml` runs the `api` service with `NODE_ENV=production`. In production the fixed
development OTP is **hard-disabled** (by design) and the API refuses to start unless an OTP SMS
provider is configured (`OTP_SMS_PROVIDER=MSG91` or `TWILIO` with its key), so without those
settings you could not log in. It also serves no `/demo` page, because that page is
development-only.

So: start only the data services with Docker, and run the API itself locally in development mode.

```bash
docker compose up -d postgres redis
```

If you have no Docker, install PostgreSQL 16 and Redis 7 locally and set `DATABASE_URL` /
`REDIS_URL` accordingly; everything below is unchanged.

---

## 1. Environment

Create a `.env` file in the project root. It is git-ignored, so it stays on your machine.

Then set, in `.env`:

| Variable | Value for the demo |
| --- | --- |
| `NODE_ENV` | `development` (required, no default: enables the fixed OTP and `/demo`). The API refuses to start when it is missing, or when it is not `production` and the database or Redis is not local |
| `PORT` | `3000` |
| `DATABASE_URL` | `postgresql://sarvodaya:sarvodaya@localhost:5432/sarvodaya?schema=public` |
| `REDIS_URL` | `redis://localhost:6379` |
| `JWT_SECRET` | any 32+ character random string (`openssl rand -hex 32`) |
| `OTP_HASH_SECRET` | a **different** 32+ character random string |
| `DEV_FIXED_OTP` | `123456` |
| `DEV_FIXED_OTP_ENABLED` | `true` |
| `CORS_ORIGINS` | `http://localhost:5173` (the demo page is same-origin, so CORS is not needed) |
| `RAZORPAY_KEY_ID` | your `rzp_test_...` key id |
| `RAZORPAY_KEY_SECRET` | your test key secret |
| `RAZORPAY_WEBHOOK_SECRET` | any string you also paste into the Razorpay dashboard |
| `RAZORPAY_BASE_URL` | `https://api.razorpay.com` (leave the default for real test mode) |

`.env` is git-ignored. Never commit real keys, and never paste them into a slide.

Then:

```bash
npm install
npx prisma migrate deploy
npm run seed          # admin 9999999999, customer 9876543210, contractor 9123456780
npm run dev
```

Open <http://localhost:3000/demo>. API docs stay at <http://localhost:3000/docs>.

**No Razorpay keys yet?** You can still demo everything except the Razorpay checkout sheet by
pointing the API at the bundled mock provider (test-only, no money):

```bash
# terminal A
RAZORPAY_KEY_SECRET=demo_secret RAZORPAY_WEBHOOK_SECRET=demo_webhook_secret \
  node demo/mock-razorpay.mjs

# terminal B
RAZORPAY_KEY_ID=rzp_test_demo RAZORPAY_KEY_SECRET=demo_secret \
RAZORPAY_WEBHOOK_SECRET=demo_webhook_secret \
RAZORPAY_BASE_URL=http://127.0.0.1:4010 \
  npm run dev
```

The mock answers `POST /v1/orders`, `GET /v1/payments/{id}`, and hands back a signed checkout
response from `POST /mock/pay`. The Razorpay Checkout **sheet** in the browser still needs real
test keys, because `checkout.js` validates the key id.

---

## 1b. One login for /demo and /docs

The demo page and Swagger UI share the browser's `localStorage` entry that Swagger writes
when you press **Authorize** (`authorized`, keyed by the `bearerAuth` scheme). So you sign in
once: authorize in Swagger and open `/demo`, or sign in on `/demo` and reload `/docs`, and the
token is reused. On load the page checks the token's shape and expiry, then asks the server
(`GET /api/v1/auth/me`) before it trusts it; a rejected token is dropped and the login form
returns, as it does when a later request answers 401. A token that belongs to an admin is
never used as the customer session — Swagger keeps it, and `/demo` asks for a customer login.
**Sign out** on the page clears the shared entry, so Swagger is signed out too. If the browser
blocks storage, the page still works but forgets the login on reload.

---

## 2. Razorpay test mode setup

1. Create a Razorpay account and switch the dashboard to **Test mode**.
2. Account & Settings → API keys → generate a **test** key pair. Put the id and secret in `.env`.
3. Account & Settings → Webhooks → add `https://<your-tunnel>/api/v1/payments/razorpay/webhook`,
   set a secret, subscribe to `payment.captured`, `payment.failed` and `order.paid`. Put the same
   secret in `RAZORPAY_WEBHOOK_SECRET`. Tick the payment-captured event for the demo.
4. Account & Settings → Payment capture → switch **automatic capture on**. This is a dashboard
   setting, not code: without it a payment stays `authorized` and the API now answers
   `409 PAYMENT_NOT_CAPTURED` instead of marking the order paid. That refusal is correct — it is
   worth showing.
5. Test instruments:
   - UPI: `success@razorpay` succeeds, `failure@razorpay` fails.
   - Test mode quirk: **cancelling** a UPI payment is reported as a success by Razorpay. Say it
     out loud before it surprises the reviewer.
   - Cards: use the current numbers from Razorpay's "Test cards" docs page, not a screenshot.

---

## 3. Webhooks on a laptop

Razorpay cannot reach `localhost`. Two honest options:

**Option A — a tunnel.** Razorpay's own docs recommend `zrok` (`zrok share public localhost:3000`).
Paste the public URL into the dashboard webhook, keep the API running, and let Razorpay deliver.

**Option B — the simulator (recommended for the demo).** It builds a Razorpay-shaped body, signs
the exact raw bytes with `RAZORPAY_WEBHOOK_SECRET` (HMAC-SHA256, hex) and posts it with the
`x-razorpay-signature` header:

```bash
# captured, correct amount -> the order becomes PAID
npm run webhook:captured -- --orderId order_test_123 --paymentId pay_test_123 --amount 23700

# payment.failed -> 200, ignored, the order stays PENDING
npm run webhook:failed --  --orderId order_test_123 --paymentId pay_test_123 --amount 23700

# captured but wrong amount -> 200, matched:false, the order stays PENDING
npm run webhook:wrong-amount -- --orderId order_test_123 --paymentId pay_test_123 --amount 100
```

Take `orderId`, `paymentId` and the amount (paise) from the payment attempt you just made in the
demo page. The endpoint always answers 200 for a validly signed body and says what it did:
`{ received: true, matched: true, alreadyPaid: false }`, or
`{ received: true, matched: false, ignored: "payment.failed" }`.

---

## 4. The 10-minute demo

| # | Show | Expect |
| --- | --- | --- |
| 1 | `/demo` step 1: phone `9876543210`, Request OTP, Verify | 200s; token shown as `***` in the API log |
| 2 | Step 2: search `cement`, add two products | cart lines priced server-side |
| 3 | Step 3: Refresh cart | item total, minimum-order charge with "add ₹X more", delivery charge, grand total as separate lines |
| 4 | Step 4: COD order | order number, grand total; fresh `Idempotency-Key` visible in the log |
| 5 | Step 7: admin sign-in, "Mark packed", "Record cash" | status history grows; payment goes `PARTIALLY_PAID` → `PAID` |
| 6 | Step 4 again: ONLINE order, then step 5 "Pay online", pay with `success@razorpay` | checkout sheet in test mode, then `payment.status = PAID` |
| 7 | Step 6: Open invoice PDF | a real PDF from `/orders/{id}/invoice` |
| 8 | Terminal: `npm run webhook:failed` and `npm run webhook:wrong-amount` | `matched: false`, order unchanged |
| 9 | Terminal: `npm run typecheck && npm test` | typecheck clean, 149 tests pass |

If UPI is slow, use the simulator (step 8) to finish the online story — and say that is what you
are doing.

---

## 5. What is NOT built (say it out loud)

- **Refunds.** No refund API and no refund webhook handling (`refund.*` is acknowledged and ignored).
- **Push / WhatsApp / order-notification SMS.** Order messages are queued in the database and
  *logged*, not delivered: their providers are not implemented. The login OTP SMS is different -
  it sends for real through MSG91 or Twilio once `OTP_SMS_PROVIDER` and its key are set.
- **Quotation system.** Prices are automatic; there is no quote-and-approve step.
- **Admin screens.** The admin surface is an API; `/demo` has only the few buttons needed here.
- **A second payment gateway.** Razorpay only.
- **Partial online payments.** Online payment always takes the full amount due.

---

## 6. Reset between rehearsals

```bash
# keep the catalogue and users, drop only the demo orders/payments:
npx prisma db execute --schema prisma/schema.prisma --stdin <<'SQL'
DELETE FROM "Notification";
DELETE FROM "AuditLog";
DELETE FROM "Invoice";
DELETE FROM "OrderStatusHistory";
DELETE FROM "Payment";
DELETE FROM "OrderItem";
DELETE FROM "Order";
SQL

# or start clean (idempotent; safe to re-run):
npm run seed
```

Re-seeding never duplicates users, products, slabs or pincodes, and never overwrites prices the
owner changed.

---

## 7. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| API exits on start with "Invalid environment configuration" | a required variable is missing: `NODE_ENV`, `DATABASE_URL`, `JWT_SECRET` (32+ chars) or `OTP_HASH_SECRET` (32+ chars) |
| API refuses to start with `NODE_ENV="development"` | non-production is only allowed on a local machine (local database and Redis, no hosting marker) |
| `ECONNREFUSED 127.0.0.1:5432` | Postgres is not running: `docker compose up -d postgres` |
| `ECONNREFUSED 127.0.0.1:6379` or "Redis is not reachable" on `npm test` | Redis is not running: `docker compose up -d redis` |
| OTP not accepted | you are running with `NODE_ENV=production` (the fixed OTP is disabled). Use `npm run dev`, not the compose `api` service. For a new phone number, `verify` also needs `accountType` and `name` |
| `429 OTP_RATE_LIMITED` / `OTP_RESEND_TOO_SOON` | per-phone limits (5 OTPs per hour, 60 s cooldown). Wait, use another seeded number, or `redis-cli FLUSHDB` |
| Browser shows a CORS error | you opened the page from `file://` or another origin. Use `http://localhost:3000/demo` (same origin) |
| `503 PAYMENT_NOT_CONFIGURED` | `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` are empty. Add test keys, or use the mock provider above |
| `503` on the webhook only | `RAZORPAY_WEBHOOK_SECRET` is empty |
| `409 PAYMENT_NOT_CAPTURED` after a successful checkout | automatic capture is off in the Razorpay dashboard, or the payment is still `authorized` |
| Razorpay sheet does not open | no internet, an ad-blocker, or a fake key id (`rzp_test_demo`). Use real test keys, or use the simulator |
| `400 DELIVERY_ADDRESS_REQUIRED` at checkout | the account has no address: use "Add demo address" (pincode `411005`, which is serviceable) |
| `400 PINCODE_NOT_SERVICEABLE` | only the seeded pincodes are served (411001, 411004, 411005, 411038, 411045, 411057) |
| Port 3000 already in use | stop the other process, or run `PORT=3001 npm run dev` (then open port 3001) |
| `/demo` gives 404 | `NODE_ENV=production`. The page is deliberately absent in production |

---

## 8. Security notes for the reviewer

- The client is never trusted: the checkout HMAC **and** a `GET /v1/payments/{id}` read-back must
  both agree on `captured`, the order id and the amount before an order is marked paid.
- Webhooks act only on `payment.captured` and `order.paid`, only for the stored amount, and a
  duplicate delivery is a no-op.
- `/demo` is only mounted when `NODE_ENV !== "production"`; the fixed OTP is disabled in
  production; no key or secret is embedded in the page (the public key id arrives from the API).
- Every `/api/v1` route is rate limited per IP, with a stricter shared bucket for checkout and the
  payment routes. A request over the limit answers `429 RATE_LIMITED` with a `Retry-After` header.
- `POST /auth/logout` revokes all tokens for the account. Unpaid ONLINE orders older than
  `ONLINE_ORDER_EXPIRY_MINUTES` (default 60) are cancelled by the background worker and their
  stock is returned once.
