import crypto from 'crypto';
import { AuthTokenType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HttpError } from '../middleware/errorHandler';

export function hashAuthToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export async function createAuthToken(
  userId: number,
  type: AuthTokenType,
  ttlMinutes: number
): Promise<string> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashAuthToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    // Invalidate previous unused tokens of the same type for this user
    await tx.authToken.updateMany({
      where: {
        userId,
        type,
        usedAt: null,
      },
      data: { usedAt: new Date() },
    });

    await tx.authToken.create({
      data: {
        userId,
        type,
        tokenHash,
        expiresAt,
      },
    });
  });

  return rawToken;
}

export async function consumeAuthToken(rawToken: string, type: AuthTokenType): Promise<number> {
  const tokenHash = hashAuthToken(rawToken.trim());

  const record = await prisma.authToken.findUnique({
    where: { tokenHash },
  });

  if (!record || record.type !== type) {
    throw new HttpError(400, 'Invalid or expired link. Please request a new one.');
  }

  if (record.usedAt) {
    throw new HttpError(400, 'This link has already been used. Please request a new one.');
  }

  if (record.expiresAt < new Date()) {
    throw new HttpError(400, 'This link has expired. Please request a new one.');
  }

  // Atomic guard so concurrent requests cannot reuse the same token
  const updated = await prisma.authToken.updateMany({
    where: {
      id: record.id,
      usedAt: null,
    },
    data: { usedAt: new Date() },
  });

  if (updated.count === 0) {
    throw new HttpError(400, 'This link has already been used. Please request a new one.');
  }

  return record.userId;
}
