import { Request, Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { authenticate } from '../middleware/auth';
import { HttpError } from '../middleware/errorHandler';
import { asyncHandler } from '../utils/asyncHandler';
import {
  computeCheckoutSummary,
  finalizeOrderTransaction,
} from '../services/orderCheckout.service';
import {
  getRazorpayClient,
  verifyAndFetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from '../services/razorpay.service';
import { sendOrderConfirmationEmail } from '../services/email.service';

const router = Router();

type RawBodyRequest = Request & { rawBody?: Buffer };

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

// ---------------- RAZORPAY WEBHOOK (UNAUTHENTICATED, HMAC-VERIFIED) ----------------
router.post(
  '/razorpay/webhook',
  asyncHandler(async (req, res) => {
    if (!env.razorpayWebhookSecret) {
      throw new HttpError(500, 'RAZORPAY_WEBHOOK_SECRET is not configured in backend/.env');
    }

    const signature = req.header('x-razorpay-signature');
    const rawBody = (req as RawBodyRequest).rawBody;
    if (!signature || !rawBody) {
      throw new HttpError(400, 'Missing Razorpay webhook signature or payload');
    }

    if (!verifyWebhookSignature(rawBody, signature, env.razorpayWebhookSecret)) {
      throw new HttpError(400, 'Invalid Razorpay webhook signature');
    }

    const event = String(req.body?.event ?? '');
    const paymentEntity = req.body?.payload?.payment?.entity as
      | {
          id?: string;
          order_id?: string;
          amount?: number;
          currency?: string;
          status?: string;
          error_description?: string;
        }
      | undefined;
    const refundEntity = req.body?.payload?.refund?.entity as
      | {
          id?: string;
          payment_id?: string;
          status?: string;
        }
      | undefined;

    if (event === 'payment.captured' || event === 'order.paid') {
      const razorpayOrderId = paymentEntity?.order_id;
      const razorpayPaymentId = paymentEntity?.id;
      const paidAmountPaise = Number(paymentEntity?.amount);
      const paidCurrency = String(paymentEntity?.currency ?? '').toUpperCase();

      if (!razorpayOrderId || !razorpayPaymentId) {
        res.json({ ok: true, ignored: true, reason: 'Missing payment/order ID in payload' });
        return;
      }

      const existingOrder = await prisma.order.findFirst({
        where: {
          OR: [{ razorpayOrderId }, { razorpayPaymentId }],
        },
        select: { id: true, orderNumber: true },
      });

      if (existingOrder) {
        await prisma.razorpayAttempt.updateMany({
          where: { razorpayOrderId },
          data: {
            status: 'PAID',
            razorpayPaymentId,
            orderId: existingOrder.id,
            lastError: null,
          },
        });
        res.json({ ok: true, alreadyProcessed: true, orderNumber: existingOrder.orderNumber });
        return;
      }

      const attempt = await prisma.razorpayAttempt.findUnique({
        where: { razorpayOrderId },
      });

      if (!attempt) {
        console.warn('[Razorpay Webhook] No attempt record found for order:', razorpayOrderId);
        res.json({ ok: true, ignored: true, reason: 'No matching payment attempt found' });
        return;
      }

      if (
        !Number.isFinite(paidAmountPaise) ||
        paidAmountPaise !== attempt.amountPaise ||
        (paidCurrency && paidCurrency !== attempt.currency.toUpperCase())
      ) {
        await prisma.razorpayAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'NEEDS_REVIEW',
            razorpayPaymentId,
            lastError: `Amount/currency mismatch (expected ${attempt.amountPaise} ${attempt.currency}, got ${paidAmountPaise} ${paidCurrency})`,
          },
        });
        res.json({ ok: true, flagged: 'NEEDS_REVIEW' });
        return;
      }

      if (
        !attempt.shippingName ||
        !attempt.shippingPhone ||
        !attempt.shippingAddress ||
        !attempt.shippingCity ||
        !attempt.shippingState ||
        !attempt.shippingPostal ||
        !attempt.shippingCountry
      ) {
        await prisma.razorpayAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'NEEDS_REVIEW',
            razorpayPaymentId,
            lastError: 'Missing shipping address; cannot auto-create order from webhook',
          },
        });
        res.json({ ok: true, flagged: 'NEEDS_REVIEW' });
        return;
      }

      try {
        const order = await finalizeOrderTransaction(attempt.userId, {
          shippingName: attempt.shippingName,
          shippingPhone: attempt.shippingPhone,
          shippingAddress: attempt.shippingAddress,
          shippingCity: attempt.shippingCity,
          shippingState: attempt.shippingState,
          shippingPostal: attempt.shippingPostal,
          shippingCountry: attempt.shippingCountry,
          paymentMethod: 'RAZORPAY',
          paymentStatus: 'PAID',
          razorpayOrderId,
          razorpayPaymentId,
          couponCode: attempt.couponCode,
          notes: attempt.notes,
          expectedAmountPaise: attempt.amountPaise,
        });

        await prisma.razorpayAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'PAID',
            razorpayPaymentId,
            orderId: order.id,
            lastError: null,
          },
        });

        void sendOrderConfirmationEmail(order.id);

        res.json({ ok: true, orderNumber: order.orderNumber, recoveredByWebhook: true });
        return;
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          const raceOrder = await prisma.order.findFirst({
            where: { OR: [{ razorpayOrderId }, { razorpayPaymentId }] },
            select: { id: true, orderNumber: true },
          });
          if (raceOrder) {
            await prisma.razorpayAttempt.update({
              where: { id: attempt.id },
              data: {
                status: 'PAID',
                razorpayPaymentId,
                orderId: raceOrder.id,
                lastError: null,
              },
            });
          }
          res.json({ ok: true, alreadyProcessed: true, orderNumber: raceOrder?.orderNumber });
          return;
        }

        if (err instanceof HttpError) {
          await prisma.razorpayAttempt.update({
            where: { id: attempt.id },
            data: {
              status: 'NEEDS_REVIEW',
              razorpayPaymentId,
              lastError: err.message,
            },
          });
          res.json({ ok: true, flagged: 'NEEDS_REVIEW', reason: err.message });
          return;
        }

        throw err;
      }
    }

    if (event === 'payment.failed') {
      const razorpayOrderId = paymentEntity?.order_id;
      if (razorpayOrderId) {
        await prisma.razorpayAttempt.updateMany({
          where: { razorpayOrderId, status: { not: 'PAID' } },
          data: {
            status: 'FAILED',
            razorpayPaymentId: paymentEntity?.id ?? null,
            lastError: paymentEntity?.error_description ?? 'Payment failed at Razorpay',
          },
        });
      }
      res.json({ ok: true });
      return;
    }

    if (event === 'refund.processed' || event === 'refund.failed') {
      const refundId = refundEntity?.id;
      const paymentId = refundEntity?.payment_id;
      if (refundId || paymentId) {
        const nextStatus = event === 'refund.processed' ? 'PROCESSED' : 'FAILED';
        await prisma.order.updateMany({
          where: {
            OR: [
              ...(refundId ? [{ razorpayRefundId: refundId }] : []),
              ...(paymentId ? [{ razorpayPaymentId: paymentId }] : []),
            ],
          },
          data: {
            ...(refundId ? { razorpayRefundId: refundId } : {}),
            refundStatus: nextStatus,
            ...(event === 'refund.processed'
              ? { paymentStatus: 'REFUNDED', refundedAt: new Date() }
              : {}),
          },
        });
      }
      res.json({ ok: true });
      return;
    }

    res.json({ ok: true, ignored: true, event });
  })
);

// ---------------- AUTHENTICATED CHECKOUT ROUTES ----------------
router.use(authenticate);

const createRazorpayOrderSchema = z.object({
  couponCode: z.string().trim().toUpperCase().optional().nullable(),
  shippingName: z.string().trim().min(2).max(120).optional().nullable(),
  shippingPhone: z.string().trim().min(5).max(30).optional().nullable(),
  shippingAddress: z.string().trim().min(5).max(500).optional().nullable(),
  shippingCity: z.string().trim().min(2).max(100).optional().nullable(),
  shippingState: z.string().trim().min(2).max(100).optional().nullable(),
  shippingPostal: z.string().trim().min(3).max(20).optional().nullable(),
  shippingCountry: z.string().trim().min(2).max(100).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

router.post(
  '/razorpay/order',
  asyncHandler(async (req, res) => {
    const input = createRazorpayOrderSchema.parse(req.body ?? {});
    const summary = await computeCheckoutSummary(prisma, req.user!.id, input.couponCode);

    const amountInSmallestUnit = Math.round(summary.total * 100);
    if (amountInSmallestUnit < 100) {
      throw new HttpError(400, 'Order total must be at least 1.00 to pay via Razorpay');
    }

    const rzp = getRazorpayClient();
    const rzpOrder = await rzp.orders.create({
      amount: amountInSmallestUnit,
      currency: env.razorpayCurrency,
      receipt: `rcpt_${req.user!.id}_${Date.now()}`,
    });

    await prisma.razorpayAttempt.create({
      data: {
        razorpayOrderId: rzpOrder.id,
        userId: req.user!.id,
        amountPaise: amountInSmallestUnit,
        currency: env.razorpayCurrency,
        couponCode: summary.appliedCouponCode,
        shippingName: input.shippingName ?? null,
        shippingPhone: input.shippingPhone ?? null,
        shippingAddress: input.shippingAddress ?? null,
        shippingCity: input.shippingCity ?? null,
        shippingState: input.shippingState ?? null,
        shippingPostal: input.shippingPostal ?? null,
        shippingCountry: input.shippingCountry ?? null,
        notes: input.notes ?? null,
        status: 'CREATED',
      },
    });

    res.json({
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: env.razorpayKeyId,
      summary: {
        subtotal: summary.subtotal,
        discountAmount: summary.discountAmount,
        shippingFee: summary.shippingFee,
        taxAmount: summary.taxAmount,
        total: summary.total,
      },
    });
  })
);

const verifyRazorpaySchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
  shippingName: z.string().trim().min(2).max(120),
  shippingPhone: z.string().trim().min(5).max(30),
  shippingAddress: z.string().trim().min(5).max(500),
  shippingCity: z.string().trim().min(2).max(100),
  shippingState: z.string().trim().min(2).max(100),
  shippingPostal: z.string().trim().min(3).max(20),
  shippingCountry: z.string().trim().min(2).max(100),
  couponCode: z.string().trim().toUpperCase().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

router.post(
  '/razorpay/verify',
  asyncHandler(async (req, res) => {
    const data = verifyRazorpaySchema.parse(req.body);

    if (!env.razorpayKeySecret) {
      throw new HttpError(500, 'Razorpay secret is not configured');
    }

    if (
      !verifyCheckoutSignature(
        data.razorpay_order_id,
        data.razorpay_payment_id,
        data.razorpay_signature,
        env.razorpayKeySecret
      )
    ) {
      throw new HttpError(400, 'Invalid Razorpay payment signature');
    }

    // Replay & idempotency check
    const existingOrder = await prisma.order.findFirst({
      where: {
        OR: [
          { razorpayOrderId: data.razorpay_order_id },
          { razorpayPaymentId: data.razorpay_payment_id },
        ],
      },
      include: {
        items: {
          include: {
            seller: { select: { id: true, storeName: true, storeSlug: true } },
          },
        },
      },
    });

    if (existingOrder) {
      if (existingOrder.userId !== req.user!.id) {
        throw new HttpError(409, 'This Razorpay payment has already been used for another order');
      }
      res.status(200).json({ order: existingOrder, alreadyProcessed: true });
      return;
    }

    const attempt = await prisma.razorpayAttempt.findUnique({
      where: { razorpayOrderId: data.razorpay_order_id },
    });

    if (attempt && attempt.userId !== req.user!.id) {
      throw new HttpError(403, 'This payment session does not belong to your account');
    }

    // Verify expected order total against cart summary AND saved attempt amount
    const summary = await computeCheckoutSummary(prisma, req.user!.id, data.couponCode);
    const expectedAmountPaise = Math.round(summary.total * 100);

    if (attempt && attempt.amountPaise !== expectedAmountPaise) {
      throw new HttpError(
        400,
        'Your cart or coupon changed after payment was initiated. Please contact support with your payment ID.'
      );
    }

    // Cross-check directly with Razorpay API: order_id, status, currency, and exact amount
    await verifyAndFetchRazorpayPayment({
      razorpayOrderId: data.razorpay_order_id,
      razorpayPaymentId: data.razorpay_payment_id,
      expectedAmountPaise,
      expectedCurrency: attempt?.currency ?? env.razorpayCurrency,
    });

    try {
      const order = await finalizeOrderTransaction(req.user!.id, {
        shippingName: data.shippingName,
        shippingPhone: data.shippingPhone,
        shippingAddress: data.shippingAddress,
        shippingCity: data.shippingCity,
        shippingState: data.shippingState,
        shippingPostal: data.shippingPostal,
        shippingCountry: data.shippingCountry,
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
        razorpayOrderId: data.razorpay_order_id,
        razorpayPaymentId: data.razorpay_payment_id,
        couponCode: data.couponCode ?? null,
        notes: data.notes ?? null,
        expectedAmountPaise,
      });

      if (attempt) {
        await prisma.razorpayAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'PAID',
            razorpayPaymentId: data.razorpay_payment_id,
            orderId: order.id,
            lastError: null,
          },
        });
      }

      void sendOrderConfirmationEmail(order.id);

      res.status(201).json({ order });
    } catch (err) {
      // Handle race condition where webhook created the order milliseconds earlier
      if (isUniqueConstraintError(err)) {
        const raceOrder = await prisma.order.findFirst({
          where: {
            OR: [
              { razorpayOrderId: data.razorpay_order_id },
              { razorpayPaymentId: data.razorpay_payment_id },
            ],
          },
          include: {
            items: {
              include: {
                seller: { select: { id: true, storeName: true, storeSlug: true } },
              },
            },
          },
        });
        if (raceOrder && raceOrder.userId === req.user!.id) {
          res.status(200).json({ order: raceOrder, alreadyProcessed: true });
          return;
        }
        throw new HttpError(409, 'This Razorpay payment has already been processed');
      }
      throw err;
    }
  })
);

export default router;
