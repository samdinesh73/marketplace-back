import crypto from 'crypto';
import Razorpay from 'razorpay';
import { env } from '../config/env';
import { HttpError } from '../middleware/errorHandler';

export function getRazorpayClient(): Razorpay {
  if (!env.razorpayKeyId || !env.razorpayKeySecret) {
    throw new HttpError(500, 'Razorpay credentials are not configured in backend/.env');
  }
  return new Razorpay({
    key_id: env.razorpayKeyId,
    key_secret: env.razorpayKeySecret,
  });
}

function safeEqualHex(expectedHex: string, providedHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(providedHex, 'utf8');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export function verifyCheckoutSignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  razorpaySignature: string,
  secret: string
): boolean {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  return safeEqualHex(expected, razorpaySignature);
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  providedSignature: string,
  webhookSecret: string
): boolean {
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');
  return safeEqualHex(expected, providedSignature);
}

export async function verifyAndFetchRazorpayPayment(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  expectedAmountPaise: number;
  expectedCurrency: string;
}) {
  const rzp = getRazorpayClient();
  let payment: {
    id: string;
    order_id?: string | null;
    amount?: number | string;
    currency?: string;
    status?: string;
  };

  try {
    payment = (await rzp.payments.fetch(params.razorpayPaymentId)) as typeof payment;
  } catch (err) {
    const msg =
      err && typeof err === 'object' && 'error' in err
        ? String((err as { error?: { description?: string } }).error?.description ?? 'Failed to fetch payment from Razorpay')
        : 'Failed to fetch payment from Razorpay';
    throw new HttpError(502, `Unable to verify payment with Razorpay: ${msg}`);
  }

  if (payment.order_id !== params.razorpayOrderId) {
    throw new HttpError(400, 'Razorpay payment does not belong to this order');
  }

  const status = String(payment.status ?? '').toLowerCase();
  if (status !== 'captured' && status !== 'authorized') {
    throw new HttpError(400, `Razorpay payment is not completed (status: ${status || 'unknown'})`);
  }

  const paidCurrency = String(payment.currency ?? '').toUpperCase();
  if (paidCurrency !== params.expectedCurrency.toUpperCase()) {
    throw new HttpError(
      400,
      `Payment currency mismatch (expected ${params.expectedCurrency}, got ${paidCurrency || 'unknown'})`
    );
  }

  const paidAmount = Number(payment.amount);
  if (!Number.isFinite(paidAmount) || paidAmount !== params.expectedAmountPaise) {
    throw new HttpError(
      400,
      `Payment amount mismatch (expected ${(params.expectedAmountPaise / 100).toFixed(2)}, paid ${(paidAmount / 100).toFixed(2)})`
    );
  }

  return payment;
}

export async function refundRazorpayPayment(params: {
  paymentId: string;
  amountPaise: number;
  orderNumber: string;
  reason: string;
}): Promise<{ refundId: string; status: string }> {
  const rzp = getRazorpayClient();

  if (!Number.isFinite(params.amountPaise) || params.amountPaise <= 0) {
    throw new HttpError(400, 'Invalid refund amount');
  }

  try {
    const refund = (await rzp.payments.refund(params.paymentId, {
      amount: params.amountPaise,
      speed: 'normal',
      notes: {
        orderNumber: params.orderNumber,
        reason: params.reason.slice(0, 200),
      },
    })) as { id: string; status?: string };

    if (!refund?.id) {
      throw new HttpError(502, 'Razorpay did not return a refund ID');
    }

    return {
      refundId: refund.id,
      status: String(refund.status ?? 'pending').toUpperCase(),
    };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const description =
      err && typeof err === 'object' && 'error' in err
        ? String((err as { error?: { description?: string } }).error?.description ?? 'Refund rejected by Razorpay')
        : err instanceof Error
          ? err.message
          : 'Refund rejected by Razorpay';
    throw new HttpError(502, `Razorpay refund failed: ${description}`);
  }
}
