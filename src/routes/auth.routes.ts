import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../utils/asyncHandler';
import { clearAuthCookie, setAuthCookie, signAuthToken } from '../utils/jwt';
import { authenticate } from '../middleware/auth';
import { HttpError } from '../middleware/errorHandler';
import { toSlug } from '../utils/slug';

const router = Router();

const userSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  phone: true,
  address: true,
  city: true,
  state: true,
  postalCode: true,
  country: true,
  createdAt: true,
  seller: {
    select: {
      id: true,
      storeName: true,
      storeSlug: true,
      description: true,
      logoUrl: true,
      bannerUrl: true,
      supportEmail: true,
      supportPhone: true,
      commissionRate: true,
      status: true,
      isVerified: true,
    },
  },
} as const;

function serializeUser<T extends { seller?: { commissionRate: unknown } | null }>(user: T) {
  return {
    ...user,
    seller: user.seller
      ? {
          ...user.seller,
          commissionRate: Number(user.seller.commissionRate),
        }
      : null,
  };
}

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
  email: z.string().trim().email('Valid email required').toLowerCase(),
  password: z.string().min(6, 'Password must be at least 6 characters').max(100),
});

const registerSellerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
  email: z.string().trim().email('Valid email required').toLowerCase(),
  password: z.string().min(6, 'Password must be at least 6 characters').max(100),
  storeName: z.string().trim().min(2, 'Store name must be at least 2 characters').max(120),
  description: z.string().trim().max(1000).optional().nullable(),
  phone: z.string().trim().max(30).optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  state: z.string().trim().max(100).optional().nullable(),
  postalCode: z.string().trim().max(20).optional().nullable(),
  country: z.string().trim().max(100).optional().nullable(),
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email required').toLowerCase(),
  password: z.string().min(1, 'Password is required'),
});

const profileSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(30).optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  state: z.string().trim().max(100).optional().nullable(),
  postalCode: z.string().trim().max(20).optional().nullable(),
  country: z.string().trim().max(100).optional().nullable(),
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(6, 'New password must be at least 6 characters').max(100),
});

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    const data = registerSchema.parse(req.body);

    const existing = await prisma.user.findUnique({ where: { email: data.email } });
    if (existing) {
      throw new HttpError(409, 'An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(data.password, 10);
    const user = await prisma.user.create({
      data: {
        name: data.name,
        email: data.email,
        passwordHash,
        role: 'CUSTOMER',
      },
      select: userSelect,
    });

    const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });
    setAuthCookie(res, token);

    res.status(201).json({ user: serializeUser(user), token });
  })
);

router.post(
  '/register-seller',
  asyncHandler(async (req, res) => {
    const data = registerSellerSchema.parse(req.body);

    const setting = await prisma.storeSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1 },
    });

    if (!setting.allowSellerRegistration) {
      throw new HttpError(403, 'New seller registrations are currently paused');
    }

    const existing = await prisma.user.findUnique({ where: { email: data.email } });
    if (existing) {
      throw new HttpError(409, 'An account with this email already exists');
    }

    let storeSlug = toSlug(data.storeName) || 'seller-store';
    const existingSlug = await prisma.seller.findUnique({ where: { storeSlug } });
    if (existingSlug) {
      storeSlug = `${storeSlug}-${Date.now().toString(36).slice(-4)}`;
    }

    const passwordHash = await bcrypt.hash(data.password, 10);
    const user = await prisma.user.create({
      data: {
        name: data.name,
        email: data.email,
        passwordHash,
        role: 'SELLER',
        phone: data.phone ?? null,
        address: data.address ?? null,
        city: data.city ?? null,
        state: data.state ?? null,
        postalCode: data.postalCode ?? null,
        country: data.country ?? null,
        seller: {
          create: {
            storeName: data.storeName,
            storeSlug,
            description: data.description ?? null,
            supportEmail: data.email,
            supportPhone: data.phone ?? null,
            address: data.address ?? null,
            city: data.city ?? null,
            state: data.state ?? null,
            postalCode: data.postalCode ?? null,
            country: data.country ?? null,
            commissionRate: setting.defaultCommissionPercent,
            status: 'PENDING', // Admin approves seller stores from /admin/sellers
            isVerified: false,
          },
        },
      },
      select: userSelect,
    });

    const token = signAuthToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      sellerId: user.seller?.id ?? null,
    });
    setAuthCookie(res, token);

    res.status(201).json({ user: serializeUser(user), token });
  })
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const data = loginSchema.parse(req.body);

    const user = await prisma.user.findUnique({
      where: { email: data.email },
      include: {
        seller: {
          select: {
            id: true,
            storeName: true,
            storeSlug: true,
            description: true,
            logoUrl: true,
            bannerUrl: true,
            supportEmail: true,
            supportPhone: true,
            commissionRate: true,
            status: true,
            isVerified: true,
          },
        },
      },
    });
    if (!user || !user.isActive) {
      throw new HttpError(401, 'Invalid email or password');
    }

    const isMatch = await bcrypt.compare(data.password, user.passwordHash);
    if (!isMatch) {
      throw new HttpError(401, 'Invalid email or password');
    }

    const token = signAuthToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      sellerId: user.seller?.id ?? null,
    });
    setAuthCookie(res, token);

    res.json({
      user: serializeUser({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phone: user.phone,
        address: user.address,
        city: user.city,
        state: user.state,
        postalCode: user.postalCode,
        country: user.country,
        createdAt: user.createdAt,
        seller: user.seller,
      }),
      token,
    });
  })
);

router.post('/logout', (_req, res) => {
  clearAuthCookie(res);
  res.json({ message: 'Signed out successfully' });
});

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: userSelect,
    });

    if (!user) {
      throw new HttpError(404, 'User not found');
    }

    res.json({ user: serializeUser(user) });
  })
);

router.put(
  '/profile',
  authenticate,
  asyncHandler(async (req, res) => {
    const data = profileSchema.parse(req.body);
    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data,
      select: userSelect,
    });
    res.json({ user: serializeUser(user) });
  })
);

router.put(
  '/password',
  authenticate,
  asyncHandler(async (req, res) => {
    const data = passwordSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) {
      throw new HttpError(404, 'User not found');
    }

    const valid = await bcrypt.compare(data.currentPassword, user.passwordHash);
    if (!valid) {
      throw new HttpError(400, 'Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(data.newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
    });

    res.json({ message: 'Password updated successfully' });
  })
);

export default router;
