import { Router } from 'express';
import multer from 'multer';
import { OrderStatus, Prisma } from '@prisma/client';
import { z } from 'zod';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { authenticate, requireSeller } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { HttpError } from '../middleware/errorHandler';
import { toSlug } from '../utils/slug';
import { parseCsvRecords, SAMPLE_PRODUCTS_CSV, serializeProductsToCsv } from '../utils/csv';
import { imageUpload, documentUpload } from '../utils/upload';
import { syncParentOrderStatus } from '../utils/orderStatus';
import { sendOrderStatusEmail } from '../services/email.service';
import {
  assertNotAutoCategory,
  AUTO_CATEGORY_SLUGS,
  getAutoCategoryMessage,
  isAutoCategorySlug,
} from '../utils/autoCategories';
import {
  getSettlementCutoffDate,
  getSettlementEligibleDate,
  SETTLEMENT_HOLD_DAYS,
} from '../utils/settlements';

const router = Router();
router.use(authenticate, requireSeller);

function getSellerId(req: Express.Request): number {
  const id = req.user?.sellerId;
  if (!id) {
    throw new HttpError(403, 'Seller profile not found');
  }
  return id;
}

// ---------------- UPLOADS ----------------
router.post('/upload', imageUpload.single('image'), (req, res) => {
  if (!req.file) {
    throw new HttpError(400, 'No image file provided');
  }
  res.status(201).json({ url: `/uploads/${req.file.filename}`, filename: req.file.filename });
});

router.post('/upload-multiple', imageUpload.array('images', 10), (req, res) => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) {
    throw new HttpError(400, 'No image files provided');
  }
  res.status(201).json({ urls: files.map((f) => `/uploads/${f.filename}`) });
});

router.post('/upload-document', documentUpload.single('document'), (req, res) => {
  if (!req.file) {
    throw new HttpError(400, 'No document file provided');
  }
  res.status(201).json({ url: `/uploads/${req.file.filename}`, filename: req.file.filename });
});

// ---------------- SELLER DASHBOARD ----------------
router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);

    const [
      seller,
      totalProducts,
      activeProducts,
      salesAgg,
      orderGroupCount,
      statusGroups,
      lowStockProducts,
      recentOrderItems,
      topOrderItems,
    ] = await Promise.all([
      prisma.seller.findUniqueOrThrow({ where: { id: sellerId } }),
      prisma.product.count({ where: { sellerId } }),
      prisma.product.count({ where: { sellerId, isActive: true } }),
      prisma.orderItem.aggregate({
        where: { sellerId, sellerStatus: { not: 'CANCELLED' } },
        _sum: { lineTotal: true, commissionAmount: true, sellerEarning: true, quantity: true },
      }),
      prisma.orderItem.groupBy({
        by: ['orderId'],
        where: { sellerId },
      }),
      prisma.orderItem.groupBy({
        by: ['sellerStatus'],
        where: { sellerId },
        _count: { sellerStatus: true },
      }),
      prisma.product.findMany({
        where: { sellerId, stock: { lte: 10 }, isActive: true },
        orderBy: { stock: 'asc' },
        take: 6,
        select: { id: true, name: true, sku: true, stock: true, imageUrl: true, price: true },
      }),
      prisma.orderItem.findMany({
        where: { sellerId },
        orderBy: { order: { createdAt: 'desc' } },
        take: 8,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              createdAt: true,
              shippingName: true,
              paymentStatus: true,
              user: { select: { name: true, email: true } },
            },
          },
        },
      }),
      prisma.orderItem.groupBy({
        by: ['productId', 'productName'],
        where: { sellerId, sellerStatus: { not: 'CANCELLED' } },
        _sum: { quantity: true, lineTotal: true, sellerEarning: true },
        orderBy: { _sum: { lineTotal: 'desc' } },
        take: 5,
      }),
    ]);

    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    const recentSalesItems = await prisma.orderItem.findMany({
      where: {
        sellerId,
        sellerStatus: { not: 'CANCELLED' },
        order: { createdAt: { gte: sevenDaysAgo } },
      },
      select: {
        lineTotal: true,
        sellerEarning: true,
        order: { select: { createdAt: true } },
      },
    });

    const dailyMap = new Map<string, number>();
    for (let i = 0; i < 7; i++) {
      const d = new Date(sevenDaysAgo);
      d.setDate(sevenDaysAgo.getDate() + i);
      dailyMap.set(d.toISOString().slice(0, 10), 0);
    }

    for (const item of recentSalesItems) {
      const key = item.order.createdAt.toISOString().slice(0, 10);
      dailyMap.set(
        key,
        Number(((dailyMap.get(key) ?? 0) + Number(item.sellerEarning || item.lineTotal)).toFixed(2))
      );
    }

    res.json({
      seller: {
        id: seller.id,
        storeName: seller.storeName,
        storeSlug: seller.storeSlug,
        status: seller.status,
        isVerified: seller.isVerified,
        commissionRate: Number(seller.commissionRate),
      },
      kpis: {
        grossRevenue: Number(salesAgg._sum.lineTotal ?? 0),
        platformCommission: Number(salesAgg._sum.commissionAmount ?? 0),
        netEarnings: Number(salesAgg._sum.sellerEarning ?? 0),
        unitsSold: salesAgg._sum.quantity ?? 0,
        totalOrders: orderGroupCount.length,
        totalProducts,
        activeProducts,
      },
      itemsByStatus: statusGroups.map((s) => ({
        status: s.sellerStatus,
        count: s._count.sellerStatus,
      })),
      lowStockProducts: lowStockProducts.map((p) => ({
        ...p,
        price: Number(p.price),
      })),
      recentItems: recentOrderItems.map((item) => ({
        id: item.id,
        orderId: item.orderId,
        orderNumber: item.order.orderNumber,
        createdAt: item.order.createdAt,
        customerName: item.order.user?.name ?? item.order.shippingName,
        productName: item.productName,
        variantName: item.variantName,
        quantity: item.quantity,
        lineTotal: Number(item.lineTotal),
        sellerEarning: Number(item.sellerEarning),
        commissionAmount: Number(item.commissionAmount),
        sellerStatus: item.sellerStatus,
        paymentStatus: item.order.paymentStatus,
      })),
      topProducts: topOrderItems.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        unitsSold: item._sum.quantity ?? 0,
        revenue: Number(item._sum.lineTotal ?? 0),
        netEarnings: Number(item._sum.sellerEarning ?? 0),
      })),
      salesTrend: Array.from(dailyMap.entries()).map(([date, revenue]) => ({
        date,
        revenue,
      })),
    });
  })
);

// ---------------- REFERENCE DATA ----------------
router.get(
  '/categories',
  asyncHandler(async (_req, res) => {
    const categories = await prisma.category.findMany({
      where: { isActive: true, slug: { notIn: [...AUTO_CATEGORY_SLUGS] } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, slug: true, description: true, imageUrl: true },
    });
    res.json({ categories });
  })
);

router.get(
  '/variations/attributes',
  asyncHandler(async (_req, res) => {
    const attributes = await prisma.variationAttribute.findMany({
      orderBy: { name: 'asc' },
    });
    res.json({ attributes });
  })
);

// ---------------- PRODUCTS (SCOPED TO SELLER) ----------------
const variantInputSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(120),
  attributes: z.record(z.string(), z.string()).optional().nullable(),
  sku: z.string().trim().min(2).max(80),
  price: z.number().positive(),
  compareAtPrice: z.number().positive().optional().nullable(),
  stock: z.number().int().min(0).default(0),
  imageUrl: z.string().trim().max(500).optional().nullable(),
  gallery: z.array(z.string().trim()).optional().nullable(),
  isActive: z.boolean().default(true),
});

const productSchema = z.object({
  name: z.string().trim().min(2).max(180),
  slug: z.string().trim().optional(),
  sku: z.string().trim().min(2).max(80),
  description: z.string().trim().min(5),
  price: z.number().positive(),
  compareAtPrice: z.number().positive().optional().nullable(),
  stock: z.number().int().min(0),
  imageUrl: z.string().trim().min(1).max(500),
  gallery: z.array(z.string().trim()).optional().nullable(),
  brand: z.string().trim().max(100).optional().nullable(),
  isActive: z.boolean().default(true),
  categoryId: z.number().int().positive(),
  variants: z.array(variantInputSchema).optional(),
});

router.get(
  '/products',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 10) || 10));

    const where: Prisma.ProductWhereInput = { sellerId };
    if (search) {
      where.OR = [
        { name: { contains: search } },
        { sku: { contains: search } },
        { brand: { contains: search } },
      ];
    }
    if (categoryId && !Number.isNaN(categoryId)) {
      where.categoryId = categoryId;
    }

    const [total, products] = await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          category: { select: { id: true, name: true, slug: true } },
          variants: { orderBy: { id: 'asc' } },
        },
      }),
    ]);

    res.json({
      products: products.map((p) => ({
        ...p,
        price: Number(p.price),
        compareAtPrice: p.compareAtPrice ? Number(p.compareAtPrice) : null,
        variants: p.variants.map((v) => ({
          ...v,
          price: Number(v.price),
          compareAtPrice: v.compareAtPrice ? Number(v.compareAtPrice) : null,
        })),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  })
);

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxFileSizeMb * 1024 * 1024 },
});

function parseBoolCell(raw?: string, fallback = false): boolean {
  if (!raw) return fallback;
  const v = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(v)) return true;
  if (['false', '0', 'no', 'n'].includes(v)) return false;
  return fallback;
}

router.get('/products/sample-csv', (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sample-products-import.csv"');
  res.send(SAMPLE_PRODUCTS_CSV);
});

router.get(
  '/products/export-csv',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;

    const where: Prisma.ProductWhereInput = { sellerId };
    if (search) {
      where.OR = [
        { name: { contains: search } },
        { sku: { contains: search } },
        { brand: { contains: search } },
      ];
    }
    if (categoryId && !Number.isNaN(categoryId)) {
      where.categoryId = categoryId;
    }

    const products = await prisma.product.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        category: { select: { name: true } },
        variants: { orderBy: { id: 'asc' } },
      },
    });

    const csv = serializeProductsToCsv(
      products.map((p) => ({
        name: p.name,
        sku: p.sku,
        categoryName: p.category?.name ?? 'General',
        price: Number(p.price),
        compareAtPrice: p.compareAtPrice ? Number(p.compareAtPrice) : null,
        stock: p.stock,
        brand: p.brand,
        imageUrl: p.imageUrl,
        gallery: Array.isArray(p.gallery)
          ? p.gallery.filter((u): u is string => typeof u === 'string')
          : [],
        description: p.description,
        isFeatured: p.isFeatured,
        isActive: p.isActive,
        variants: p.variants.map((v) => ({
          name: v.name,
          attributes:
            v.attributes && typeof v.attributes === 'object' && !Array.isArray(v.attributes)
              ? (v.attributes as Record<string, string>)
              : null,
          sku: v.sku,
          price: Number(v.price),
          stock: v.stock,
        })),
      }))
    );

    const dateTag = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="my-products-export-${dateTag}.csv"`
    );
    res.send(csv);
  })
);

router.post(
  '/products/import-csv',
  csvUpload.single('file'),
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const csvText = req.file
      ? req.file.buffer.toString('utf8')
      : typeof req.body?.csv === 'string'
      ? req.body.csv
      : '';

    if (!csvText.trim()) {
      throw new HttpError(400, 'Please provide a valid non-empty CSV file');
    }

    const rows = parseCsvRecords(csvText);
    if (rows.length === 0) {
      throw new HttpError(400, 'CSV must contain a header row and at least one product row');
    }

    let createdCount = 0;
    let updatedCount = 0;
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;

      try {
        const name = (row.name || '').trim();
        const sku = (row.sku || '').trim().toUpperCase();
        const categoryInput = (row.category || '').trim();
        const price = Number(row.price);

        if (!name || !sku || !categoryInput || Number.isNaN(price) || price <= 0) {
          errors.push(`Row ${rowNum}: Missing valid name, sku, category, or positive price.`);
          continue;
        }

        const catSlug = toSlug(categoryInput) || 'general';
        if (isAutoCategorySlug(catSlug)) {
          errors.push(`Row ${rowNum}: ${getAutoCategoryMessage(catSlug)}`);
          continue;
        }

        const compareAtRaw = (row.compareAtPrice || '').trim();
        const compareAtPrice =
          compareAtRaw && !Number.isNaN(Number(compareAtRaw)) && Number(compareAtRaw) > 0
            ? Number(compareAtRaw)
            : null;

        const stockRaw = Number(row.stock ?? 0);
        const stock = Number.isNaN(stockRaw) || stockRaw < 0 ? 0 : Math.floor(stockRaw);

        const imageUrl = (row.imageUrl || '').trim() || '/images/products/headphones.svg';
        const galleryRaw = (row.gallery || '').trim();
        const gallery = galleryRaw
          ? Array.from(
              new Set(
                galleryRaw
                  .split(/[|;]/)
                  .map((s) => s.trim())
                  .filter(Boolean)
              )
            )
          : [imageUrl];

        const description =
          (row.description || '').trim() || `${name} — sold by ${req.user?.sellerStoreName ?? 'our store'}.`;
        const brand = (row.brand || '').trim() || req.user?.sellerStoreName || null;
        const isActive = parseBoolCell(row.isActive, true);

        let category = await prisma.category.findFirst({
          where: {
            OR: [{ slug: catSlug }, { name: categoryInput }],
          },
        });
        if (!category) {
          category = await prisma.category.create({
            data: {
              name: categoryInput,
              slug: catSlug,
              isActive: true,
            },
          });
        }

        const existingBySku = await prisma.product.findUnique({ where: { sku } });
        if (existingBySku && existingBySku.sellerId !== sellerId) {
          errors.push(`Row ${rowNum} (${sku}): SKU is already used by another store.`);
          continue;
        }

        let slug = toSlug(name) || sku.toLowerCase();
        if (!existingBySku) {
          const slugCollision = await prisma.product.findUnique({ where: { slug } });
          if (slugCollision) {
            slug = `${slug}-${toSlug(sku)}`;
          }
        }

        const rawVariants = (row.variants || '').trim();
        const parsedVariants = rawVariants
          ? rawVariants
              .split('|')
              .map((entry, idx) => {
                const parts = entry.split(':').map((p) => p.trim());
                if (parts.length < 2) return null;
                const attrKey = parts[0] || 'Option';
                const val = parts[1];
                if (!val) return null;
                const vSku = (parts[2] || `${sku}-V${idx + 1}`).toUpperCase();
                const vPrice =
                  parts[3] && !Number.isNaN(Number(parts[3])) && Number(parts[3]) > 0
                    ? Number(parts[3])
                    : price;
                const vStock =
                  parts[4] && !Number.isNaN(Number(parts[4])) && Number(parts[4]) >= 0
                    ? Math.floor(Number(parts[4]))
                    : stock;
                return {
                  name: val,
                  attributes: { [attrKey]: val },
                  sku: vSku,
                  price: vPrice,
                  stock: vStock,
                };
              })
              .filter((v): v is NonNullable<typeof v> => Boolean(v))
          : [];

        if (existingBySku) {
          await prisma.product.update({
            where: { id: existingBySku.id },
            data: {
              name,
              description,
              price,
              compareAtPrice,
              stock,
              imageUrl,
              gallery,
              brand,
              isActive,
              categoryId: category.id,
            },
          });

          for (const v of parsedVariants) {
            const existingVar = await prisma.productVariant.findUnique({
              where: { sku: v.sku },
            });
            if (existingVar && existingVar.productId !== existingBySku.id) {
              continue;
            }
            await prisma.productVariant.upsert({
              where: { sku: v.sku },
              update: {
                name: v.name,
                attributes: v.attributes,
                price: v.price,
                stock: v.stock,
              },
              create: {
                productId: existingBySku.id,
                name: v.name,
                attributes: v.attributes,
                sku: v.sku,
                price: v.price,
                stock: v.stock,
              },
            });
          }
          updatedCount++;
        } else {
          await prisma.product.create({
            data: {
              name,
              slug,
              sku,
              description,
              price,
              compareAtPrice,
              stock,
              imageUrl,
              gallery,
              brand,
              isFeatured: false,
              isActive,
              categoryId: category.id,
              sellerId,
              ...(parsedVariants.length > 0
                ? {
                    variants: {
                      create: parsedVariants.map((v) => ({
                        name: v.name,
                        attributes: v.attributes,
                        sku: v.sku,
                        price: v.price,
                        stock: v.stock,
                      })),
                    },
                  }
                : {}),
            },
          });
          createdCount++;
        }
      } catch (err) {
        errors.push(
          `Row ${rowNum} (${row.sku || row.name || 'unknown'}): ${
            err instanceof Error ? err.message : 'Import failed'
          }`
        );
      }
    }

    res.json({
      importedCount: createdCount + updatedCount,
      createdCount,
      updatedCount,
      skippedCount: errors.length,
      errors,
    });
  })
);

router.post(
  '/products',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const data = productSchema.parse(req.body);
    await assertNotAutoCategory(data.categoryId);
    let slug = data.slug && data.slug.length > 0 ? toSlug(data.slug) : toSlug(data.name);

    const existingSlug = await prisma.product.findUnique({ where: { slug } });
    if (existingSlug) {
      slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
    }

    const product = await prisma.product.create({
      data: {
        name: data.name,
        slug,
        sku: data.sku.toUpperCase(),
        description: data.description,
        price: data.price,
        compareAtPrice: data.compareAtPrice ?? null,
        stock: data.stock,
        imageUrl: data.imageUrl,
        gallery: data.gallery && data.gallery.length > 0 ? data.gallery : [data.imageUrl],
        brand: data.brand ?? req.user?.sellerStoreName ?? null,
        isFeatured: false,
        isActive: data.isActive,
        categoryId: data.categoryId,
        sellerId,
        ...(data.variants && data.variants.length > 0
          ? {
              variants: {
                create: data.variants.map((v) => ({
                  name: v.name,
                  attributes: v.attributes ?? Prisma.JsonNull,
                  sku: v.sku.toUpperCase(),
                  price: v.price,
                  compareAtPrice: v.compareAtPrice ?? null,
                  stock: v.stock,
                  imageUrl: v.imageUrl ?? null,
                  gallery: v.gallery && v.gallery.length > 0 ? v.gallery : Prisma.JsonNull,
                  isActive: v.isActive,
                })),
              },
            }
          : {}),
      },
      include: {
        category: { select: { id: true, name: true, slug: true } },
        variants: { orderBy: { id: 'asc' } },
      },
    });

    res.status(201).json({
      product: {
        ...product,
        price: Number(product.price),
        compareAtPrice: product.compareAtPrice ? Number(product.compareAtPrice) : null,
        variants: product.variants.map((v) => ({
          ...v,
          price: Number(v.price),
          compareAtPrice: v.compareAtPrice ? Number(v.compareAtPrice) : null,
        })),
      },
    });
  })
);

router.put(
  '/products/:id',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const id = Number(req.params.id);
    const data = productSchema.parse(req.body);
    await assertNotAutoCategory(data.categoryId);

    const existing = await prisma.product.findFirst({ where: { id, sellerId } });
    if (!existing) {
      throw new HttpError(404, 'Product not found in your store');
    }

    const slug = data.slug && data.slug.length > 0 ? toSlug(data.slug) : toSlug(data.name);

    const product = await prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        data: {
          name: data.name,
          slug,
          sku: data.sku.toUpperCase(),
          description: data.description,
          price: data.price,
          compareAtPrice: data.compareAtPrice ?? null,
          stock: data.stock,
          imageUrl: data.imageUrl,
          gallery: data.gallery && data.gallery.length > 0 ? data.gallery : [data.imageUrl],
          brand: data.brand ?? null,
          isActive: data.isActive,
          categoryId: data.categoryId,
        },
      });

      if (data.variants !== undefined) {
        const keepIds = data.variants
          .map((v) => v.id)
          .filter((vid): vid is number => typeof vid === 'number');

        await tx.productVariant.deleteMany({
          where: {
            productId: id,
            ...(keepIds.length > 0 ? { id: { notIn: keepIds } } : {}),
          },
        });

        for (const v of data.variants) {
          if (v.id) {
            await tx.productVariant.updateMany({
              where: { id: v.id, productId: id },
              data: {
                name: v.name,
                attributes: v.attributes ?? Prisma.JsonNull,
                sku: v.sku.toUpperCase(),
                price: v.price,
                compareAtPrice: v.compareAtPrice ?? null,
                stock: v.stock,
                imageUrl: v.imageUrl ?? null,
                gallery: v.gallery && v.gallery.length > 0 ? v.gallery : Prisma.JsonNull,
                isActive: v.isActive,
              },
            });
          } else {
            await tx.productVariant.create({
              data: {
                productId: id,
                name: v.name,
                attributes: v.attributes ?? Prisma.JsonNull,
                sku: v.sku.toUpperCase(),
                price: v.price,
                compareAtPrice: v.compareAtPrice ?? null,
                stock: v.stock,
                imageUrl: v.imageUrl ?? null,
                gallery: v.gallery && v.gallery.length > 0 ? v.gallery : Prisma.JsonNull,
                isActive: v.isActive,
              },
            });
          }
        }
      }

      return tx.product.findUniqueOrThrow({
        where: { id },
        include: {
          category: { select: { id: true, name: true, slug: true } },
          variants: { orderBy: { id: 'asc' } },
        },
      });
    });

    res.json({
      product: {
        ...product,
        price: Number(product.price),
        compareAtPrice: product.compareAtPrice ? Number(product.compareAtPrice) : null,
        variants: product.variants.map((v) => ({
          ...v,
          price: Number(v.price),
          compareAtPrice: v.compareAtPrice ? Number(v.compareAtPrice) : null,
        })),
      },
    });
  })
);

router.patch(
  '/products/:id/stock',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const id = Number(req.params.id);
    const { stock } = z.object({ stock: z.number().int().min(0) }).parse(req.body);

    const existing = await prisma.product.findFirst({ where: { id, sellerId } });
    if (!existing) {
      throw new HttpError(404, 'Product not found in your store');
    }

    const product = await prisma.product.update({
      where: { id },
      data: { stock },
    });
    res.json({ product: { ...product, price: Number(product.price) } });
  })
);

router.delete(
  '/products/:id',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const id = Number(req.params.id);

    const existing = await prisma.product.findFirst({ where: { id, sellerId } });
    if (!existing) {
      throw new HttpError(404, 'Product not found in your store');
    }

    const orderItemCount = await prisma.orderItem.count({ where: { productId: id } });
    if (orderItemCount > 0) {
      const archived = await prisma.product.update({
        where: { id },
        data: { isActive: false },
      });
      res.json({
        archived: true,
        message: 'Product has order history, so it was archived instead of deleted.',
        product: archived,
      });
      return;
    }

    await prisma.product.delete({ where: { id } });
    res.json({ deleted: true });
  })
);

// ---------------- ORDERS (SELLER-SCOPED LINE ITEMS) ----------------
router.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const where: Prisma.OrderItemWhereInput = { sellerId };
    if (status && status !== 'ALL') {
      where.sellerStatus = status as OrderStatus;
    }
    if (search) {
      where.OR = [
        { productName: { contains: search } },
        { order: { orderNumber: { contains: search } } },
        { order: { shippingName: { contains: search } } },
        { order: { user: { email: { contains: search } } } },
      ];
    }

    const items = await prisma.orderItem.findMany({
      where,
      orderBy: { order: { createdAt: 'desc' } },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            paymentStatus: true,
            paymentMethod: true,
            shippingName: true,
            shippingPhone: true,
            shippingAddress: true,
            shippingCity: true,
            shippingState: true,
            shippingPostal: true,
            shippingCountry: true,
            notes: true,
            createdAt: true,
            user: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    res.json({
      items: items.map((item) => ({
        id: item.id,
        orderId: item.orderId,
        productId: item.productId,
        variantId: item.variantId,
        variantName: item.variantName,
        productName: item.productName,
        productImage: item.productImage,
        unitPrice: Number(item.unitPrice),
        quantity: item.quantity,
        lineTotal: Number(item.lineTotal),
        sellerStatus: item.sellerStatus,
        commissionRate: Number(item.commissionRate),
        commissionAmount: Number(item.commissionAmount),
        sellerEarning: Number(item.sellerEarning),
        courierName: item.courierName,
        trackingNumber: item.trackingNumber,
        trackingUrl: item.trackingUrl,
        estimatedDelivery: item.estimatedDelivery,
        shippedAt: item.shippedAt,
        deliveredAt: item.deliveredAt,
        order: item.order,
      })),
    });
  })
);

const sellerOrderStatusSchema = z.object({
  status: z.nativeEnum(OrderStatus),
  courierName: z.string().trim().max(100).optional().nullable(),
  trackingNumber: z.string().trim().max(100).optional().nullable(),
  trackingUrl: z
    .string()
    .trim()
    .max(500)
    .refine(
      (v) => !v || v.startsWith('https://') || v.startsWith('http://'),
      'Tracking URL must start with http:// or https://'
    )
    .optional()
    .nullable(),
  estimatedDelivery: z.string().trim().optional().nullable(),
});

router.patch(
  '/orders/:itemId/status',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const itemId = Number(req.params.itemId);
    const { status, courierName, trackingNumber, trackingUrl, estimatedDelivery } =
      sellerOrderStatusSchema.parse(req.body);

    const parsedEta =
      estimatedDelivery && estimatedDelivery.trim().length > 0
        ? new Date(estimatedDelivery)
        : undefined;
    if (parsedEta && Number.isNaN(parsedEta.getTime())) {
      throw new HttpError(400, 'Invalid estimated delivery date');
    }

    const existing = await prisma.orderItem.findFirst({
      where: { id: itemId, sellerId },
    });

    if (!existing) {
      throw new HttpError(404, 'Order item not found in your store');
    }

    const result = await prisma.$transaction(async (tx) => {
      if (existing.sellerStatus !== 'CANCELLED' && status === 'CANCELLED') {
        if (existing.variantId) {
          await tx.productVariant.update({
            where: { id: existing.variantId },
            data: { stock: { increment: existing.quantity } },
          });
        } else {
          await tx.product.update({
            where: { id: existing.productId },
            data: { stock: { increment: existing.quantity } },
          });
        }
      } else if (existing.sellerStatus === 'CANCELLED' && status !== 'CANCELLED') {
        if (existing.variantId) {
          const v = await tx.productVariant.findUnique({ where: { id: existing.variantId } });
          if (!v || v.stock < existing.quantity) {
            throw new HttpError(400, `Insufficient stock to reopen ${existing.productName}`);
          }
          await tx.productVariant.update({
            where: { id: existing.variantId },
            data: { stock: { decrement: existing.quantity } },
          });
        } else {
          const p = await tx.product.findUnique({ where: { id: existing.productId } });
          if (!p || p.stock < existing.quantity) {
            throw new HttpError(400, `Insufficient stock to reopen ${existing.productName}`);
          }
          await tx.product.update({
            where: { id: existing.productId },
            data: { stock: { decrement: existing.quantity } },
          });
        }
      }

      const updatedItem = await tx.orderItem.update({
        where: { id: itemId },
        data: {
          sellerStatus: status,
          ...(courierName !== undefined ? { courierName: courierName || null } : {}),
          ...(trackingNumber !== undefined ? { trackingNumber: trackingNumber || null } : {}),
          ...(trackingUrl !== undefined ? { trackingUrl: trackingUrl || null } : {}),
          ...(estimatedDelivery !== undefined
            ? { estimatedDelivery: parsedEta ?? null }
            : {}),
          ...(status === 'SHIPPED' && !existing.shippedAt ? { shippedAt: new Date() } : {}),
          ...(status === 'DELIVERED' && !existing.deliveredAt ? { deliveredAt: new Date() } : {}),
        },
      });

      const orderStatus = await syncParentOrderStatus(tx, existing.orderId);
      return { updatedItem, orderStatus };
    });

    if (result.orderStatus && result.orderStatus !== existing.sellerStatus) {
      void sendOrderStatusEmail({ orderId: existing.orderId, status: result.orderStatus });
    }

    res.json({
      item: {
        ...result.updatedItem,
        unitPrice: Number(result.updatedItem.unitPrice),
        lineTotal: Number(result.updatedItem.lineTotal),
        commissionRate: Number(result.updatedItem.commissionRate),
        commissionAmount: Number(result.updatedItem.commissionAmount),
        sellerEarning: Number(result.updatedItem.sellerEarning),
      },
      orderStatus: result.orderStatus,
    });
  })
);

// ---------------- SELLER COUPONS ----------------
const couponSchema = z.object({
  code: z.string().trim().min(2).max(50).toUpperCase(),
  description: z.string().trim().max(255).optional().nullable(),
  discountType: z.enum(['PERCENTAGE', 'FIXED']),
  discountValue: z.number().positive(),
  minOrderAmount: z.number().min(0).default(0),
  maxUses: z.number().int().positive().optional().nullable(),
  isActive: z.boolean().default(true),
  expiresAt: z.string().optional().nullable(),
});

router.get(
  '/coupons',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const coupons = await prisma.coupon.findMany({
      where: { sellerId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      coupons: coupons.map((c) => ({
        ...c,
        discountValue: Number(c.discountValue),
        minOrderAmount: Number(c.minOrderAmount),
      })),
    });
  })
);

router.post(
  '/coupons',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const data = couponSchema.parse(req.body);
    const coupon = await prisma.coupon.create({
      data: {
        code: data.code,
        description: data.description ?? null,
        discountType: data.discountType,
        discountValue: data.discountValue,
        minOrderAmount: data.minOrderAmount,
        maxUses: data.maxUses ?? null,
        isActive: data.isActive,
        expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
        sellerId,
      },
    });
    res.status(201).json({
      coupon: {
        ...coupon,
        discountValue: Number(coupon.discountValue),
        minOrderAmount: Number(coupon.minOrderAmount),
      },
    });
  })
);

router.put(
  '/coupons/:id',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const id = Number(req.params.id);
    const existing = await prisma.coupon.findFirst({ where: { id, sellerId } });
    if (!existing) {
      throw new HttpError(404, 'Coupon not found in your store');
    }
    const data = couponSchema.parse(req.body);
    const coupon = await prisma.coupon.update({
      where: { id },
      data: {
        code: data.code,
        description: data.description ?? null,
        discountType: data.discountType,
        discountValue: data.discountValue,
        minOrderAmount: data.minOrderAmount,
        maxUses: data.maxUses ?? null,
        isActive: data.isActive,
        expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
      },
    });
    res.json({
      coupon: {
        ...coupon,
        discountValue: Number(coupon.discountValue),
        minOrderAmount: Number(coupon.minOrderAmount),
      },
    });
  })
);

router.delete(
  '/coupons/:id',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const id = Number(req.params.id);
    const existing = await prisma.coupon.findFirst({ where: { id, sellerId } });
    if (!existing) {
      throw new HttpError(404, 'Coupon not found in your store');
    }
    await prisma.coupon.delete({ where: { id } });
    res.json({ deleted: true });
  })
);

// ---------------- SELLER STORE PROFILE ----------------
const sellerProfileSchema = z.object({
  storeName: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).optional().nullable(),
  logoUrl: z.string().trim().max(500).optional().nullable(),
  bannerUrl: z.string().trim().max(500).optional().nullable(),
  supportEmail: z.string().trim().email().optional().nullable(),
  supportPhone: z.string().trim().max(30).optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  state: z.string().trim().max(100).optional().nullable(),
  postalCode: z.string().trim().max(20).optional().nullable(),
  country: z.string().trim().max(100).optional().nullable(),
  accountHolderName: z.string().trim().max(120).optional().nullable(),
  bankName: z.string().trim().max(120).optional().nullable(),
  bankAccountNumber: z.string().trim().max(40).optional().nullable(),
  bankIfscCode: z.string().trim().max(20).toUpperCase().optional().nullable(),
  upiId: z.string().trim().max(100).optional().nullable(),
  gstNumber: z.string().trim().max(25).toUpperCase().optional().nullable(),
  panNumber: z.string().trim().max(20).toUpperCase().optional().nullable(),
  kycDocumentUrl: z.string().trim().max(500).optional().nullable(),
});

router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const seller = await prisma.seller.findUniqueOrThrow({ where: { id: sellerId } });
    res.json({
      seller: {
        ...seller,
        commissionRate: Number(seller.commissionRate),
      },
    });
  })
);

router.put(
  '/profile',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const data = sellerProfileSchema.parse(req.body);
    const current = await prisma.seller.findUniqueOrThrow({
      where: { id: sellerId },
      select: { kycStatus: true },
    });

    const hasPayoutOrKyc = Boolean(
      (data.bankAccountNumber && data.bankIfscCode) ||
        data.upiId ||
        data.gstNumber ||
        data.panNumber ||
        data.kycDocumentUrl
    );
    const nextKycStatus =
      hasPayoutOrKyc && (current.kycStatus === 'PENDING' || current.kycStatus === 'REJECTED')
        ? 'SUBMITTED'
        : current.kycStatus;

    const seller = await prisma.seller.update({
      where: { id: sellerId },
      data: {
        ...data,
        kycStatus: nextKycStatus,
      },
    });
    res.json({
      seller: {
        ...seller,
        commissionRate: Number(seller.commissionRate),
      },
    });
  })
);

// ---------------- SELLER SETTLEMENTS ----------------
router.get(
  '/settlements',
  asyncHandler(async (req, res) => {
    const sellerId = getSellerId(req);
    const now = new Date();
    const cutoff = getSettlementCutoffDate(now);

    const [seller, unsettledItems, history] = await Promise.all([
      prisma.seller.findUniqueOrThrow({
        where: { id: sellerId },
        select: {
          id: true,
          storeName: true,
          commissionRate: true,
          kycStatus: true,
          kycNotes: true,
        },
      }),
      prisma.orderItem.findMany({
        where: {
          sellerId,
          sellerStatus: { not: 'CANCELLED' },
          settledAt: null,
          order: { status: { not: 'CANCELLED' } },
        },
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              createdAt: true,
              paymentStatus: true,
              paymentMethod: true,
            },
          },
        },
        orderBy: { order: { createdAt: 'asc' } },
      }),
      prisma.settlement.findMany({
        where: { sellerId },
        orderBy: { settledAt: 'desc' },
        take: 100,
      }),
    ]);

    const dueItems = [];
    const upcomingItems = [];
    let dueAmount = 0;
    let upcomingAmount = 0;

    for (const item of unsettledItems) {
      const eligibleAt = getSettlementEligibleDate(item.order.createdAt);
      const isDue = item.order.createdAt <= cutoff;
      const sellerEarning = Number(item.sellerEarning);
      const row = {
        id: item.id,
        orderId: item.orderId,
        orderNumber: item.order.orderNumber,
        orderDate: item.order.createdAt,
        eligibleAt,
        productName: item.productName,
        variantName: item.variantName,
        quantity: item.quantity,
        lineTotal: Number(item.lineTotal),
        commissionRate: Number(item.commissionRate),
        commissionAmount: Number(item.commissionAmount),
        sellerEarning,
        sellerStatus: item.sellerStatus,
        paymentStatus: item.order.paymentStatus,
      };
      if (isDue) {
        dueItems.push(row);
        dueAmount += sellerEarning;
      } else {
        upcomingItems.push(row);
        upcomingAmount += sellerEarning;
      }
    }

    const settledAmount = Number(
      history.reduce((sum, s) => sum + Number(s.amount), 0).toFixed(2)
    );

    res.json({
      summary: {
        holdDays: SETTLEMENT_HOLD_DAYS,
        commissionRate: Number(seller.commissionRate),
        kycStatus: seller.kycStatus,
        kycNotes: seller.kycNotes,
        dueAmount: Number(dueAmount.toFixed(2)),
        dueItemCount: dueItems.length,
        upcomingAmount: Number(upcomingAmount.toFixed(2)),
        upcomingItemCount: upcomingItems.length,
        settledAmount,
        settledCount: history.length,
      },
      dueItems,
      upcomingItems,
      history: history.map((s) => ({
        id: s.id,
        settlementRef: s.settlementRef,
        amount: Number(s.amount),
        commissionTotal: Number(s.commissionTotal),
        grossTotal: Number(s.grossTotal),
        itemCount: s.itemCount,
        paymentRef: s.paymentRef,
        notes: s.notes,
        settledAt: s.settledAt,
      })),
    });
  })
);

export default router;
