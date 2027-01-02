import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'path';
import { env } from './config/env';
import { errorHandler } from './middleware/errorHandler';
import { apiLimiter, paymentsLimiter } from './middleware/rateLimit';
import authRoutes from './routes/auth.routes';
import categoriesRoutes from './routes/categories.routes';
import productsRoutes from './routes/products.routes';
import cartRoutes from './routes/cart.routes';
import wishlistRoutes from './routes/wishlist.routes';
import couponsRoutes from './routes/coupons.routes';
import ordersRoutes from './routes/orders.routes';
import paymentsRoutes from './routes/payments.routes';
import settingsRoutes from './routes/settings.routes';
import adminRoutes from './routes/admin.routes';
import sellersRoutes from './routes/sellers.routes';
import sellerRoutes from './routes/seller.routes';
import bannersRoutes from './routes/banners.routes';

const app = express();

// Trust first reverse proxy hop (Nginx, Render, Railway, etc.) so IP-based rate limiting works accurately
app.set('trust proxy', 1);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

app.use(
  cors({
    origin: env.frontendUrl,
    credentials: true,
  })
);

app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      if ((req.url ?? '').startsWith('/api/payments/razorpay/webhook')) {
        (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  })
);
app.use(cookieParser());
app.use('/uploads', express.static(path.resolve(process.cwd(), env.uploadDir)));

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'store-backend', timestamp: new Date().toISOString() });
});

app.use('/api', apiLimiter);

app.use('/api/auth', authRoutes);
app.use('/api/categories', categoriesRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/wishlist', wishlistRoutes);
app.use('/api/coupons', couponsRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/payments', paymentsLimiter, paymentsRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/sellers', sellersRoutes);
app.use('/api/seller', sellerRoutes);
app.use('/api/banners', bannersRoutes);

app.use((_req, res) => {
  res.status(404).json({ message: 'API route not found' });
});

app.use(errorHandler);

export default app;
