import { PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HttpError } from '../middleware/errorHandler';
import { generateOrderNumber } from '../utils/slug';
import { calculateCouponDiscount } from '../routes/coupons.routes';
import {
  collectLineVariantIds,
  formatSelectedOptionsLabel,
  normalizeSelectedOptions,
  resolveLineVariantImage,
} from '../utils/variants';

export interface ShippingOrderInput {
  shippingName: string;
  shippingPhone: string;
  shippingAddress: string;
  shippingCity: string;
  shippingState: string;
  shippingPostal: string;
  shippingCountry: string;
  paymentMethod: string;
  paymentStatus: PaymentStatus;
  couponCode?: string | null;
  notes?: string | null;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
  expectedAmountPaise?: number;
}

export interface ComputedCheckoutSummary {
  subtotal: number;
  discountAmount: number;
  shippingFee: number;
  taxAmount: number;
  total: number;
  appliedCouponCode: string | null;
  couponId: number | null;
  lineItems: {
    productId: number;
    sellerId: number | null;
    variantId: number | null;
    variantName: string | null;
    productName: string;
    productImage: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
    sellerStatus: 'PENDING';
    commissionRate: number;
    commissionAmount: number;
    sellerEarning: number;
  }[];
}

export async function computeCheckoutSummary(
  tx: Prisma.TransactionClient | typeof prisma,
  userId: number,
  couponCode?: string | null
): Promise<ComputedCheckoutSummary> {
  const setting = await tx.storeSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });

  const cartItems = await tx.cartItem.findMany({
    where: { userId },
    include: {
      product: {
        include: {
          seller: { select: { id: true, commissionRate: true, status: true, storeName: true } },
          variants: { where: { isActive: true }, orderBy: { id: 'asc' } },
        },
      },
      variant: true,
    },
  });

  if (cartItems.length === 0) {
    throw new HttpError(400, 'Your cart is empty');
  }

  let subtotal = 0;
  const lineItems: ComputedCheckoutSummary['lineItems'] = [];

  for (const item of cartItems) {
    if (
      !item.product.isActive ||
      (item.variant && !item.variant.isActive) ||
      (item.product.seller && item.product.seller.status !== 'APPROVED')
    ) {
      throw new HttpError(400, `${item.product.name} is no longer available`);
    }

    const selectedOptions = normalizeSelectedOptions(item.selectedOptions, item.variant);
    const referencedIds = collectLineVariantIds(item.variantId, selectedOptions);
    const referencedVariants = item.product.variants.filter((v) =>
      referencedIds.includes(v.id)
    );

    if (referencedIds.length > 0 && referencedVariants.length !== referencedIds.length) {
      throw new HttpError(400, `${item.product.name} selected option is no longer available`);
    }

    const availableStock =
      referencedVariants.length > 0
        ? Math.min(...referencedVariants.map((v) => v.stock))
        : item.variant
        ? item.variant.stock
        : item.product.stock;

    const variantLabel = formatSelectedOptionsLabel(selectedOptions, item.variant?.name ?? null);
    const label = variantLabel ? `${item.product.name} (${variantLabel})` : item.product.name;

    if (availableStock < item.quantity) {
      throw new HttpError(
        400,
        `Insufficient stock for ${label} (${availableStock} remaining)`
      );
    }

    const unitPrice = item.variant ? Number(item.variant.price) : Number(item.product.price);
    const lineTotal = Number((unitPrice * item.quantity).toFixed(2));
    subtotal += lineTotal;

    const commissionRate = item.product.seller
      ? Number(item.product.seller.commissionRate)
      : Number(setting.defaultCommissionPercent);
    const commissionAmount = item.product.seller
      ? Number(((lineTotal * commissionRate) / 100).toFixed(2))
      : 0;
    const sellerEarning = Number((lineTotal - commissionAmount).toFixed(2));

    const productImage = resolveLineVariantImage(
      item.variant,
      selectedOptions,
      item.product.variants,
      item.product.imageUrl
    );

    lineItems.push({
      productId: item.productId,
      sellerId: item.product.sellerId ?? null,
      variantId: item.variantId ?? null,
      variantName: variantLabel,
      productName: item.product.name,
      productImage,
      unitPrice,
      quantity: item.quantity,
      lineTotal,
      sellerStatus: 'PENDING',
      commissionRate: item.product.seller ? commissionRate : 0,
      commissionAmount,
      sellerEarning,
    });
  }

  subtotal = Number(subtotal.toFixed(2));

  let discountAmount = 0;
  let appliedCouponCode: string | null = null;
  let couponId: number | null = null;

  if (couponCode) {
    const coupon = await tx.coupon.findUnique({ where: { code: couponCode.toUpperCase() } });
    if (!coupon) {
      throw new HttpError(404, 'Coupon code not found');
    }

    if (coupon.sellerId) {
      const sellerSubtotal = Number(
        lineItems
          .filter((l) => l.sellerId === coupon.sellerId)
          .reduce((sum, l) => sum + l.lineTotal, 0)
          .toFixed(2)
      );
      if (sellerSubtotal <= 0) {
        throw new HttpError(
          400,
          'This coupon only applies to products from its issuing seller store'
        );
      }
      discountAmount = calculateCouponDiscount(coupon, sellerSubtotal);
    } else {
      discountAmount = calculateCouponDiscount(coupon, subtotal);
    }

    appliedCouponCode = coupon.code;
    couponId = coupon.id;
  }

  const discountedSubtotal = Math.max(0, subtotal - discountAmount);
  const shippingFee =
    discountedSubtotal >= Number(setting.freeShippingThreshold)
      ? 0
      : Number(setting.flatShippingFee);
  const taxAmount = Number(
    ((discountedSubtotal * Number(setting.taxRatePercent)) / 100).toFixed(2)
  );
  const total = Number((discountedSubtotal + shippingFee + taxAmount).toFixed(2));

  return {
    subtotal,
    discountAmount,
    shippingFee,
    taxAmount,
    total,
    appliedCouponCode,
    couponId,
    lineItems,
  };
}

export async function finalizeOrderTransaction(
  userId: number,
  input: ShippingOrderInput
) {
  return prisma.$transaction(async (tx) => {
    const summary = await computeCheckoutSummary(tx, userId, input.couponCode);

    if (
      input.expectedAmountPaise !== undefined &&
      Math.round(summary.total * 100) !== input.expectedAmountPaise
    ) {
      throw new HttpError(
        400,
        `Order total changed since payment was initiated (expected ${(input.expectedAmountPaise / 100).toFixed(2)}, current ${summary.total.toFixed(2)})`
      );
    }

    for (const line of summary.lineItems) {
      if (line.variantId) {
        await tx.productVariant.update({
          where: { id: line.variantId },
          data: { stock: { decrement: line.quantity } },
        });
      } else {
        await tx.product.update({
          where: { id: line.productId },
          data: { stock: { decrement: line.quantity } },
        });
      }
    }

    if (summary.couponId) {
      await tx.coupon.update({
        where: { id: summary.couponId },
        data: { usedCount: { increment: 1 } },
      });
    }

    const order = await tx.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId,
        status: 'PENDING',
        paymentStatus: input.paymentStatus,
        paymentMethod: input.paymentMethod,
        razorpayOrderId: input.razorpayOrderId ?? null,
        razorpayPaymentId: input.razorpayPaymentId ?? null,
        subtotal: summary.subtotal,
        discountAmount: summary.discountAmount,
        shippingFee: summary.shippingFee,
        taxAmount: summary.taxAmount,
        total: summary.total,
        couponCode: summary.appliedCouponCode,
        shippingName: input.shippingName,
        shippingPhone: input.shippingPhone,
        shippingAddress: input.shippingAddress,
        shippingCity: input.shippingCity,
        shippingState: input.shippingState,
        shippingPostal: input.shippingPostal,
        shippingCountry: input.shippingCountry,
        notes: input.notes ?? null,
        items: {
          create: summary.lineItems,
        },
      },
      include: {
        items: {
          include: {
            seller: { select: { id: true, storeName: true, storeSlug: true } },
          },
        },
      },
    });

    await tx.cartItem.deleteMany({ where: { userId } });

    return order;
  });
}
