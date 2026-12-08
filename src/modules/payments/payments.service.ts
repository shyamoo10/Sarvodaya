import type { AccountType } from '@prisma/client';
import { env } from '../../config/env';
import { ErrorCode } from '../../config/error-codes';
import { ApiError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import {
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from '../../lib/razorpay';
import { syncOrderPayments } from '../orders/order.actions.service';
import type { VerifyOnlinePaymentInput } from './payment.schemas';

type PaymentUser = { id: string; accountType: AccountType };

export type OnlinePaymentIntent = {
  keyId: string;
  razorpayOrderId: string;
  amountPaise: number;
  currency: string;
  orderNumber: string;
};

/**
 * Starts (or restarts) an online payment for an ONLINE order. The app receives the
 * public key id and the Razorpay order id only; the secret stays on the server.
 */
export async function startOnlinePayment(
  user: PaymentUser,
  orderId: string,
): Promise<OnlinePaymentIntent> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId: user.id },
  });
  if (!order) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, 'Order not found');
  }
  if (order.status === 'CANCELLED') {
    throw new ApiError(409, ErrorCode.ORDER_NOT_PAYABLE, 'This order was cancelled');
  }
  if (order.paymentMethod !== 'ONLINE') {
    throw new ApiError(
      400,
      ErrorCode.PAYMENT_NOT_ALLOWED,
      order.paymentMethod === 'CREDIT'
        ? 'This order is set to pay later by credit terms'
        : 'This order is set to cash on delivery',
    );
  }

  const amountDuePaise = order.grandTotalPaise - order.amountPaidPaise;
  if (amountDuePaise <= 0) {
    throw new ApiError(409, ErrorCode.PAYMENT_ALREADY_SETTLED, 'This order is already fully paid');
  }
  if (!env.razorpay.isConfigured) {
    throw new ApiError(
      503,
      ErrorCode.PAYMENT_NOT_CONFIGURED,
      'Online payment is not set up yet. Please choose cash on delivery or contact the shop.',
    );
  }

  const pending = await prisma.payment.findFirst({
    where: {
      orderId: order.id,
      provider: 'RAZORPAY',
      status: 'PENDING',
      providerOrderId: { not: null },
      amountPaise: amountDuePaise,
    },
    orderBy: { createdAt: 'desc' },
  });

  if (pending?.providerOrderId) {
    return {
      keyId: env.razorpay.keyId,
      razorpayOrderId: pending.providerOrderId,
      amountPaise: pending.amountPaise,
      currency: order.currency,
      orderNumber: order.orderNumber,
    };
  }

  const providerOrder = await createRazorpayOrder({
    amountPaise: amountDuePaise,
    receipt: order.orderNumber,
    notes: { orderId: order.id, orderNumber: order.orderNumber },
  });

  await prisma.payment.create({
    data: {
      orderId: order.id,
      provider: 'RAZORPAY',
      status: 'PENDING',
      amountPaise: amountDuePaise,
      providerOrderId: providerOrder.id,
    },
  });

  return {
    keyId: env.razorpay.keyId,
    razorpayOrderId: providerOrder.id,
    amountPaise: amountDuePaise,
    currency: order.currency,
    orderNumber: order.orderNumber,
  };
}

/**
 * Checks the checkout response from Razorpay. Only a valid HMAC signature can make
 * a payment count; the client's word alone never does.
 */
export async function verifyOnlinePayment(
  user: PaymentUser,
  input: VerifyOnlinePaymentInput,
): Promise<{ orderId: string; alreadyVerified: boolean }> {
  const payment = await prisma.payment.findFirst({
    where: { providerOrderId: input.razorpayOrderId, provider: 'RAZORPAY' },
    include: { order: { select: { id: true, userId: true, status: true } } },
  });

  if (!payment || (user.accountType !== 'ADMIN' && payment.order.userId !== user.id)) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, 'Payment not found for this order');
  }
  if (payment.status === 'SUCCEEDED') {
    return { orderId: payment.order.id, alreadyVerified: true };
  }
  if (payment.order.status === 'CANCELLED') {
    throw new ApiError(409, ErrorCode.ORDER_NOT_PAYABLE, 'This order was cancelled');
  }
  if (!env.razorpay.keySecret) {
    throw new ApiError(503, ErrorCode.PAYMENT_NOT_CONFIGURED, 'Online payment is not set up yet');
  }

  const valid = verifyCheckoutSignature({
    razorpayOrderId: input.razorpayOrderId,
    razorpayPaymentId: input.razorpayPaymentId,
    signature: input.razorpaySignature,
  });
  if (!valid) {
    throw new ApiError(
      400,
      ErrorCode.PAYMENT_SIGNATURE_INVALID,
      'We could not verify this payment. If money was deducted, it will be confirmed automatically.',
    );
  }

  // The signature proves Razorpay sent the checkout response. It does not prove
  // the money moved: an "authorized" payment can still be cancelled, so the
  // payment itself is read back from Razorpay before anything is marked paid.
  const providerPayment = await fetchRazorpayPayment(input.razorpayPaymentId);

  if (providerPayment.status !== 'captured') {
    throw new ApiError(
      409,
      ErrorCode.PAYMENT_NOT_CAPTURED,
      providerPayment.status === 'authorized'
        ? 'This payment is authorised but not captured yet. If money was deducted, it will be confirmed automatically.'
        : 'This payment has not been completed. Please try again.',
      { providerStatus: providerPayment.status ?? 'unknown' },
    );
  }

  if (providerPayment.order_id !== input.razorpayOrderId) {
    throw new ApiError(
      400,
      ErrorCode.PAYMENT_DETAILS_MISMATCH,
      'This payment belongs to a different order. Please contact the shop.',
      { razorpayOrderId: input.razorpayOrderId, providerOrderId: providerPayment.order_id ?? null },
    );
  }

  if (providerPayment.amount !== payment.amountPaise) {
    throw new ApiError(
      400,
      ErrorCode.PAYMENT_AMOUNT_INVALID,
      'The amount paid does not match this order. Please contact the shop.',
      {
        expectedAmountPaise: payment.amountPaise,
        paidAmountPaise: providerPayment.amount ?? null,
      },
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCEEDED',
        providerPaymentId: input.razorpayPaymentId,
        razorpaySignatureVerified: true,
        receivedAt: new Date(),
      },
    });
    await syncOrderPayments(tx, payment.order.id);
  });

  return { orderId: payment.order.id, alreadyVerified: false };
}

type RazorpayWebhookBody = {
  event?: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; amount?: number; status?: string } };
    order?: { entity?: { id?: string; amount?: number; status?: string } };
  };
};

/**
 * The only events allowed to mark a payment as received. A signed payment.failed,
 * payment.authorized or refund.* must never move an order to PAID.
 */
const PAID_WEBHOOK_EVENTS = new Set(['payment.captured', 'order.paid']);

export type RazorpayWebhookResult = {
  received: true;
  matched: boolean;
  alreadyPaid?: boolean;
  /** The event name, when the event was acknowledged but deliberately not acted on. */
  ignored?: string;
};

/**
 * Razorpay webhook. The body is signed, so a forged call cannot mark an order paid.
 * Only a captured payment for exactly the stored amount changes state, and
 * duplicate deliveries are harmless: the payment is only updated once.
 */
export async function handleRazorpayWebhook(
  rawBody: string,
  signature: string | undefined,
): Promise<RazorpayWebhookResult> {
  if (!env.razorpay.isWebhookConfigured) {
    throw new ApiError(503, ErrorCode.PAYMENT_NOT_CONFIGURED, 'The payment webhook is not set up');
  }
  if (!verifyWebhookSignature(rawBody, signature)) {
    throw new ApiError(400, ErrorCode.PAYMENT_SIGNATURE_INVALID, 'Invalid webhook signature');
  }

  let body: RazorpayWebhookBody;
  try {
    body = JSON.parse(rawBody) as RazorpayWebhookBody;
  } catch {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, 'Webhook body is not valid JSON');
  }

  const event = body.event?.trim();
  // Acknowledge every event so Razorpay stops retrying, but act only on the two
  // that mean money has actually been captured.
  if (!event || !PAID_WEBHOOK_EVENTS.has(event)) {
    logger.info({ event: event ?? null }, 'Razorpay webhook ignored: event does not confirm money');
    return { received: true, matched: false, ignored: event ?? 'unknown' };
  }

  const paymentEntity = body.payload?.payment?.entity;
  const orderEntity = body.payload?.order?.entity;
  const providerOrderId =
    paymentEntity?.order_id ?? (event === 'order.paid' ? orderEntity?.id : undefined);
  const providerPaymentId = paymentEntity?.id;

  if (!providerOrderId) {
    logger.warn({ event }, 'Razorpay webhook without an order id');
    return { received: true, matched: false };
  }

  const payment = await prisma.payment.findFirst({
    where: { providerOrderId, provider: 'RAZORPAY' },
    include: { order: { select: { id: true, status: true } } },
  });
  if (!payment) {
    logger.warn({ providerOrderId }, 'Razorpay webhook for an unknown payment');
    return { received: true, matched: false };
  }

  // The signed amount must match the stored one: a validly signed capture for a
  // different amount must never settle the order.
  const webhookAmountPaise = paymentEntity?.amount ?? orderEntity?.amount;
  if (typeof webhookAmountPaise !== 'number' || webhookAmountPaise !== payment.amountPaise) {
    logger.warn(
      {
        orderId: payment.order.id,
        razorpayOrderId: providerOrderId,
        expectedAmountPaise: payment.amountPaise,
        webhookAmountPaise: webhookAmountPaise ?? null,
      },
      'Razorpay webhook amount does not match the stored payment',
    );
    return { received: true, matched: false };
  }

  if (payment.status === 'SUCCEEDED') {
    return { received: true, matched: true, alreadyPaid: true };
  }
  if (payment.order.status === 'CANCELLED') {
    logger.warn({ orderId: payment.order.id }, 'Razorpay payment for a cancelled order');
    return { received: true, matched: true, alreadyPaid: false };
  }


  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCEEDED',
        providerPaymentId: providerPaymentId ?? null,
        razorpaySignatureVerified: true,
        receivedAt: new Date(),
      },
    });
    await syncOrderPayments(tx, payment.order.id);
  });

  return { received: true, matched: true, alreadyPaid: false };
}
