import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { api, API, auth } from './helpers';
import { loginAsAdmin } from './catalog-helpers';
import { placeOrder, readyBuyer } from './order-helpers';
import {
  expireUnpaidOnlineOrders,
  UNPAID_ONLINE_ORDER_CANCEL_REASON,
} from '../src/modules/orders/order.actions.service';

const stockOf = async (productId: string) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** Moves an order's placedAt into the past, as if it had been left unpaid. */
async function backdateOrder(orderId: string, minutes: number) {
  await prisma.order.update({
    where: { id: orderId },
    data: { placedAt: minutesAgo(minutes) },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('unpaid online order expiry', () => {
  it('cancels an old unpaid ONLINE order, restores stock once, and leaves a young one alone', async () => {
    const { token, product } = await readyBuyer({ quantity: 2 });
    const placed = await placeOrder(token, { paymentMethod: 'ONLINE' });
    expect(placed.status).toBe(201);
    const orderId = placed.body.data.id as string;
    expect(await stockOf(product.id)).toBe(998);

    // A fresh order is still inside the default 60 minute window.
    expect(await expireUnpaidOnlineOrders()).toEqual({ expired: 0 });

    await backdateOrder(orderId, 61);

    // Two workers running together must not restore the stock twice.
    const [first, second] = await Promise.all([
      expireUnpaidOnlineOrders(),
      expireUnpaidOnlineOrders(),
    ]);
    expect(first.expired + second.expired).toBe(1);
    expect(await expireUnpaidOnlineOrders()).toEqual({ expired: 0 });

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { statusHistory: { orderBy: { createdAt: 'asc' } } },
    });
    expect(stored.status).toBe('CANCELLED');
    expect(stored.cancelReason).toBe(UNPAID_ONLINE_ORDER_CANCEL_REASON);
    expect(stored.cancelledAt).not.toBeNull();
    expect(stored.statusHistory.at(-1)).toMatchObject({
      fromStatus: 'CONFIRMED',
      toStatus: 'CANCELLED',
      changedById: null,
    });

    // Stock went down once at checkout and came back once at expiry.
    expect(await stockOf(product.id)).toBe(1000);
  });

  it('never expires a paid online order', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/payments/')) {
        return new Response(
          JSON.stringify({
            id: 'pay_expiry_1',
            entity: 'payment',
            order_id: 'order_expiry_1',
            amount: 23_700,
            currency: 'INR',
            status: 'captured',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'order_expiry_1',
          amount: 23_700,
          currency: 'INR',
          status: 'created',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { token, product } = await readyBuyer({ quantity: 2 });
    const placed = await placeOrder(token, { paymentMethod: 'ONLINE' });
    expect(placed.status).toBe(201);
    const orderId = placed.body.data.id as string;

    const intent = await api()
      .post(`${API}/orders/${orderId}/payments/online`)
      .set(auth(token));
    expect(intent.status).toBe(201);

    const signature = createHmac('sha256', 'test-razorpay-key-secret')
      .update('order_expiry_1|pay_expiry_1')
      .digest('hex');
    const verified = await api()
      .post(`${API}/payments/razorpay/verify`)
      .set(auth(token))
      .send({
        razorpayOrderId: 'order_expiry_1',
        razorpayPaymentId: 'pay_expiry_1',
        razorpaySignature: signature,
      });
    expect(verified.status).toBe(200);

    await backdateOrder(orderId, 24 * 60);

    expect(await expireUnpaidOnlineOrders()).toEqual({ expired: 0 });
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(stored.status).toBe('CONFIRMED');
    expect(stored.paymentStatus).toBe('PAID');
    expect(await stockOf(product.id)).toBe(998);
  });

  it('does not expire a cash-on-delivery order left pending', async () => {
    const { token, product } = await readyBuyer({ quantity: 2 });
    const placed = await placeOrder(token, { paymentMethod: 'CASH_ON_DELIVERY' });
    expect(placed.status).toBe(201);
    const orderId = placed.body.data.id as string;

    await backdateOrder(orderId, 24 * 60);

    expect(await expireUnpaidOnlineOrders()).toEqual({ expired: 0 });
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(stored.status).toBe('CONFIRMED');
    expect(stored.paymentStatus).toBe('PENDING');
    expect(await stockOf(product.id)).toBe(998);
  });

  it('keeps a partly cancelled order safe when the customer cancels first', async () => {
    const { token, product } = await readyBuyer({ quantity: 2 });
    const placed = await placeOrder(token, { paymentMethod: 'ONLINE' });
    const orderId = placed.body.data.id as string;
    await backdateOrder(orderId, 61);

    // The customer cancels by hand in the same moment the expiry job looks at it.
    // Either may win; exactly one cancels and the stock comes back once.
    const [manual, sweep] = await Promise.all([
      api().post(`${API}/orders/${orderId}/cancel`).set(auth(token)).send({}),
      expireUnpaidOnlineOrders(),
    ]);

    if (manual.status === 200) {
      expect(manual.body.data.status).toBe('CANCELLED');
      expect(sweep).toEqual({ expired: 0 });
    } else {
      expect(manual.status).toBe(409);
      expect(manual.body.error.code).toBe('ORDER_ALREADY_CANCELLED');
      expect(sweep).toEqual({ expired: 1 });
    }
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(stored.status).toBe('CANCELLED');
    expect(await stockOf(product.id)).toBe(1000);
  });

  it('reports the expiry as an admin-visible cancellation note in the timeline', async () => {
    const { token } = await readyBuyer({ quantity: 1 });
    const placed = await placeOrder(token, { paymentMethod: 'ONLINE' });
    const orderId = placed.body.data.id as string;
    await backdateOrder(orderId, 61);

    expect((await expireUnpaidOnlineOrders()).expired).toBe(1);

    const { token: adminToken } = await loginAsAdmin();
    const seen = await api().get(`${API}/admin/orders/${orderId}`).set(auth(adminToken));
    expect(seen.status).toBe(200);
    expect(seen.body.data.status).toBe('CANCELLED');
    expect(seen.body.data.timeline.at(-1)).toMatchObject({
      toStatus: 'CANCELLED',
      changedBy: null,
    });
    expect(seen.body.data.timeline.at(-1).note).toContain('online payment was not completed');
  });
});
