import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../utils/asyncHandler';
import { HttpError } from '../middleware/errorHandler';

const router = Router();

// Public list of approved marketplace sellers/stores
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const sellers = await prisma.seller.findMany({
      where: {
        status: 'APPROVED',
        user: { isActive: true },
      },
      orderBy: [{ isVerified: 'desc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        storeName: true,
        storeSlug: true,
        description: true,
        logoUrl: true,
        bannerUrl: true,
        city: true,
        state: true,
        country: true,
        isVerified: true,
        createdAt: true,
        _count: {
          select: {
            products: { where: { isActive: true } },
          },
        },
        products: {
          where: { isActive: true },
          select: {
            reviews: { select: { rating: true } },
          },
        },
      },
    });

    res.json({
      sellers: sellers.map((s) => {
        const allRatings = s.products.flatMap((p) => p.reviews.map((r) => r.rating));
        const reviewCount = allRatings.length;
        const avgRating =
          reviewCount > 0
            ? Number((allRatings.reduce((a, b) => a + b, 0) / reviewCount).toFixed(1))
            : 0;

        return {
          id: s.id,
          storeName: s.storeName,
          storeSlug: s.storeSlug,
          description: s.description,
          logoUrl: s.logoUrl,
          bannerUrl: s.bannerUrl,
          city: s.city,
          state: s.state,
          country: s.country,
          isVerified: s.isVerified,
          createdAt: s.createdAt,
          productCount: s._count.products,
          avgRating,
          reviewCount,
        };
      }),
    });
  })
);

// Public storefront page for a single seller
router.get(
  '/:slug',
  asyncHandler(async (req, res) => {
    const slug = String(req.params.slug);
    const seller = await prisma.seller.findFirst({
      where: {
        storeSlug: slug,
        status: 'APPROVED',
        user: { isActive: true },
      },
      select: {
        id: true,
        storeName: true,
        storeSlug: true,
        description: true,
        logoUrl: true,
        bannerUrl: true,
        supportEmail: true,
        supportPhone: true,
        city: true,
        state: true,
        country: true,
        isVerified: true,
        createdAt: true,
      },
    });

    if (!seller) {
      throw new HttpError(404, 'Store not found');
    }

    const products = await prisma.product.findMany({
      where: {
        sellerId: seller.id,
        isActive: true,
        category: { isActive: true },
      },
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
      include: {
        category: { select: { id: true, name: true, slug: true } },
        seller: {
          select: { id: true, storeName: true, storeSlug: true, logoUrl: true, isVerified: true },
        },
        variants: { where: { isActive: true }, orderBy: { id: 'asc' } },
        reviews: { select: { rating: true } },
      },
    });

    const formattedProducts = products.map((p) => {
      const reviewCount = p.reviews.length;
      const avgRating =
        reviewCount > 0
          ? Number((p.reviews.reduce((sum, r) => sum + r.rating, 0) / reviewCount).toFixed(1))
          : 0;
      const { reviews: _reviews, ...rest } = p;
      return {
        ...rest,
        price: Number(p.price),
        compareAtPrice: p.compareAtPrice ? Number(p.compareAtPrice) : null,
        variants: p.variants.map((v) => ({
          ...v,
          price: Number(v.price),
          compareAtPrice: v.compareAtPrice ? Number(v.compareAtPrice) : null,
        })),
        reviewCount,
        avgRating,
      };
    });

    const allRatings = products.flatMap((p) => p.reviews.map((r) => r.rating));
    const reviewCount = allRatings.length;
    const avgRating =
      reviewCount > 0
        ? Number((allRatings.reduce((a, b) => a + b, 0) / reviewCount).toFixed(1))
        : 0;

    res.json({
      seller: {
        ...seller,
        productCount: formattedProducts.length,
        avgRating,
        reviewCount,
      },
      products: formattedProducts,
    });
  })
);

export default router;
