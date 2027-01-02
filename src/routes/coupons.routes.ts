import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../utils/asyncHandler';
import { HttpError } from '../middleware/errorHandler';
import { optionalAuthenticate } from '../middleware/auth';

const router = Router();

router.get(
  '/public',
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const coupons = await prisma.coupon.findMany({
      where: {
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      include: {
        seller: { select: { id: true, storeName: true, storeSlug: true, status: true } },
      },
      orderBy: [{ sellerId: 'asc' }, { discountValue: 'desc' }],
      take: 30,
    });

    const active = coupons
      .filter((c) => c.maxUses === null || c.usedCount < c.maxUses)
      .filter((c) => !c.seller || c.seller.status === 'APPROVED')
      .slice(0, 20)
      .map((c) => ({
        id: c.id,
        code: c.code,
        description: c.description,
        discountType: c.discountType,
        discountValue: Number(c.discountValue),
        minOrderAmount: Number(c.minOrderAmount),
        expiresAt: c.expiresAt,
        sellerId: c.sellerId,
        sellerStoreName: c.seller?.storeName ?? null,
        sellerStoreSlug: c.seller?.storeSlug ?? null,
      }));

    res.json({ coupons: active });
  })
);

const validateSchema = z.object({
  code: z.string().trim().min(1).toUpperCase(),
  subtotal: z.number().nonnegative(),
});

export function calculateCouponDiscount(
  coupon: {
    code: string;
    discountType: 'PERCENTAGE' | 'FIXED';
    discountValue: unknown;
    minOrderAmount: unknown;
    maxUses: number | null;
    usedCount: number;
    isActive: boolean;
    expiresAt: Date | null;
  },
  subtotal: number
): number {
  if (!coupon.isActive) {
    throw new HttpError(400, 'This coupon is currently inactive');
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
    throw new HttpError(400, 'This coupon has expired');
  }
  if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) {
    throw new HttpError(400, 'This coupon has reached its usage limit');
  }
  const minAmount = Number(coupon.minOrderAmount);
  if (subtotal < minAmount) {
    throw new HttpError(400, `Minimum order of ${minAmount.toFixed(2)} required for this coupon`);
  }

  const value = Number(coupon.discountValue);
  const rawDiscount =
    coupon.discountType === 'PERCENTAGE' ? (subtotal * value) / 100 : value;

  return Number(Math.min(subtotal, Math.max(0, rawDiscount)).toFixed(2));
}

router.post(
  '/validate',
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const { code, subtotal } = validateSchema.parse(req.body);
    const coupon = await prisma.coupon.findUnique({
      where: { code },
      include: { seller: { select: { id: true, storeName: true, storeSlug: true } } },
    });
    if (!coupon) {
      throw new HttpError(404, 'Invalid coupon code');
    }

    let eligibleSubtotal = subtotal;
    if (coupon.sellerId && req.user) {
      const cartItems = await prisma.cartItem.findMany({
        where: { userId: req.user.id, product: { sellerId: coupon.sellerId } },
        include: { product: true, variant: true },
      });
      eligibleSubtotal = Number(
        cartItems
          .reduce((sum, item) => {
            const unit = item.variant ? Number(item.variant.price) : Number(item.product.price);
            return sum + unit * item.quantity;
          }, 0)
          .toFixed(2)
      );
      if (eligibleSubtotal <= 0) {
        throw new HttpError(
          400,
          `This coupon only applies to items from ${coupon.seller?.storeName ?? 'its seller store'}`
        );
      }
    }

    const discountAmount = calculateCouponDiscount(coupon, eligibleSubtotal);

    res.json({
      coupon: {
        code: coupon.code,
        description: coupon.description,
        discountType: coupon.discountType,
        discountValue: Number(coupon.discountValue),
        discountAmount,
        sellerId: coupon.sellerId,
        sellerStoreName: coupon.seller?.storeName ?? null,
      },
    });
  })
);

export default router;
