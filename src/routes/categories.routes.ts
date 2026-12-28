import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../utils/asyncHandler';
import { getAutoCategoryCounts, isAutoCategorySlug } from '../utils/autoCategories';

const router = Router();

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const [categories, autoCounts] = await Promise.all([
      prisma.category.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: {
              products: { where: { isActive: true } },
            },
          },
        },
      }),
      getAutoCategoryCounts({ publicOnly: true }),
    ]);

    const formatted = categories.map((cat) =>
      isAutoCategorySlug(cat.slug)
        ? {
            ...cat,
            _count: {
              ...cat._count,
              products: autoCounts[cat.slug],
            },
          }
        : cat
    );

    res.json({ categories: formatted });
  })
);

export default router;
