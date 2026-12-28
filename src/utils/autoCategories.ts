import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HttpError } from '../middleware/errorHandler';

export const BEST_SELLERS_SLUG = 'best-sellers';
export const NEW_ARRIVALS_SLUG = 'new-arrivals';
export const TODAYS_DEALS_SLUG = 'todays-deals';
export const CLEARANCE_SLUG = 'clearance';

export const AUTO_CATEGORY_SLUGS = [
  BEST_SELLERS_SLUG,
  NEW_ARRIVALS_SLUG,
  TODAYS_DEALS_SLUG,
  CLEARANCE_SLUG,
] as const;

export type AutoCategorySlug = (typeof AUTO_CATEGORY_SLUGS)[number];

export const BEST_SELLERS_LIMIT = 20;
export const NEW_ARRIVALS_DAYS = 2;
export const TODAYS_DEALS_DAYS = 2;
export const CLEARANCE_MIN_DISCOUNT_PERCENT = 65;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isAutoCategorySlug(slug?: string | null): slug is AutoCategorySlug {
  if (!slug) return false;
  return (AUTO_CATEGORY_SLUGS as readonly string[]).includes(slug);
}

const AUTO_CATEGORY_MESSAGES: Record<AutoCategorySlug, string> = {
  [BEST_SELLERS_SLUG]:
    'Products cannot be manually added to Best Sellers. The top 20 best-selling products appear automatically.',
  [NEW_ARRIVALS_SLUG]:
    'Products cannot be manually added to New Arrivals. Products added within the last 2 days appear automatically.',
  [TODAYS_DEALS_SLUG]:
    "Products cannot be manually added to Today's Deals. Discounted products with newly updated offers appear automatically.",
  [CLEARANCE_SLUG]:
    'Products cannot be manually added to Clearance. Products with 65% or higher discount appear automatically.',
};

export function getAutoCategoryMessage(slug: AutoCategorySlug): string {
  return AUTO_CATEGORY_MESSAGES[slug];
}

export interface AutoCategoryResult {
  ids: number[];
  unitsSoldMap: Map<number, number>;
  discountMap: Map<number, number>;
}

function getDiscountPercent(price: unknown, compareAtPrice: unknown): number {
  const p = Number(price);
  const c = Number(compareAtPrice);
  if (!Number.isFinite(p) || !Number.isFinite(c) || c <= 0 || c <= p) {
    return 0;
  }
  return Number((((c - p) / c) * 100).toFixed(1));
}

function publicProductWhere(): Prisma.ProductWhereInput {
  return {
    isActive: true,
    OR: [{ sellerId: null }, { seller: { status: 'APPROVED', user: { isActive: true } } }],
  };
}

/**
 * Resolves the ordered product IDs and metadata for any automatic category slug.
 * - best-sellers: Top 20 products by non-cancelled units sold.
 * - new-arrivals: Products created within the last 2 days (newest first).
 * - todays-deals: Discounted products whose offer was updated within the last 2 days (most recently updated first).
 * - clearance: Products with >= 65% discount off compareAtPrice (highest discount first).
 */
export async function resolveAutoCategory(
  slug: AutoCategorySlug,
  options: { publicOnly?: boolean } = {}
): Promise<AutoCategoryResult> {
  const publicOnly = options.publicOnly ?? true;
  const baseWhere: Prisma.ProductWhereInput = publicOnly ? publicProductWhere() : {};
  const unitsSoldMap = new Map<number, number>();
  const discountMap = new Map<number, number>();

  if (slug === BEST_SELLERS_SLUG) {
    const grouped = await prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        sellerStatus: { not: 'CANCELLED' },
        ...(publicOnly ? { product: publicProductWhere() } : {}),
      },
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: BEST_SELLERS_LIMIT,
    });

    const ids: number[] = [];
    for (const g of grouped) {
      const qty = g._sum.quantity ?? 0;
      if (qty > 0) {
        ids.push(g.productId);
        unitsSoldMap.set(g.productId, qty);
      }
    }
    return { ids, unitsSoldMap, discountMap };
  }

  if (slug === NEW_ARRIVALS_SLUG) {
    const cutoff = new Date(Date.now() - NEW_ARRIVALS_DAYS * MS_PER_DAY);
    const rows = await prisma.product.findMany({
      where: {
        ...baseWhere,
        createdAt: { gte: cutoff },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return { ids: rows.map((r) => r.id), unitsSoldMap, discountMap };
  }

  if (slug === TODAYS_DEALS_SLUG) {
    const cutoff = new Date(Date.now() - TODAYS_DEALS_DAYS * MS_PER_DAY);
    const rows = await prisma.product.findMany({
      where: {
        ...baseWhere,
        compareAtPrice: { not: null },
        updatedAt: { gte: cutoff },
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, price: true, compareAtPrice: true },
    });

    const ids: number[] = [];
    for (const r of rows) {
      const pct = getDiscountPercent(r.price, r.compareAtPrice);
      if (pct > 0) {
        ids.push(r.id);
        discountMap.set(r.id, pct);
      }
    }
    return { ids, unitsSoldMap, discountMap };
  }

  // CLEARANCE: >= 65% discount
  const rows = await prisma.product.findMany({
    where: {
      ...baseWhere,
      compareAtPrice: { not: null },
    },
    select: { id: true, price: true, compareAtPrice: true },
  });

  const qualifying: { id: number; pct: number }[] = [];
  for (const r of rows) {
    const pct = getDiscountPercent(r.price, r.compareAtPrice);
    if (pct >= CLEARANCE_MIN_DISCOUNT_PERCENT) {
      qualifying.push({ id: r.id, pct });
    }
  }
  qualifying.sort((a, b) => b.pct - a.pct);

  for (const q of qualifying) {
    discountMap.set(q.id, q.pct);
  }
  return { ids: qualifying.map((q) => q.id), unitsSoldMap, discountMap };
}

/**
 * Returns live counts for all 4 automatic categories in parallel.
 */
export async function getAutoCategoryCounts(
  options: { publicOnly?: boolean } = {}
): Promise<Record<AutoCategorySlug, number>> {
  const [best, arrivals, deals, clearance] = await Promise.all([
    resolveAutoCategory(BEST_SELLERS_SLUG, options),
    resolveAutoCategory(NEW_ARRIVALS_SLUG, options),
    resolveAutoCategory(TODAYS_DEALS_SLUG, options),
    resolveAutoCategory(CLEARANCE_SLUG, options),
  ]);

  return {
    [BEST_SELLERS_SLUG]: best.ids.length,
    [NEW_ARRIVALS_SLUG]: arrivals.ids.length,
    [TODAYS_DEALS_SLUG]: deals.ids.length,
    [CLEARANCE_SLUG]: clearance.ids.length,
  };
}

/**
 * Rejects manual product assignment into any automatic category.
 */
export async function assertNotAutoCategory(categoryId: number): Promise<void> {
  const category = await prisma.category.findUnique({
    where: { id: categoryId },
    select: { slug: true },
  });
  if (isAutoCategorySlug(category?.slug)) {
    throw new HttpError(400, getAutoCategoryMessage(category.slug));
  }
}
