import rateLimit from 'express-rate-limit';

function createJsonLimiter(options: {
  windowMs: number;
  max: number;
  message: string;
  skip?: (req: { path?: string; originalUrl?: string }) => boolean;
}) {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { message: options.message },
    skip: options.skip,
  });
}

// General API protection (skips health check and Razorpay server-to-server webhook)
export const apiLimiter = createJsonLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: 'Too many requests from this IP. Please slow down and try again shortly.',
  skip: (req) => {
    const url = req.originalUrl ?? '';
    return url.startsWith('/api/health') || url.startsWith('/api/payments/razorpay/webhook');
  },
});

// Brute-force protection for login, registration, Google auth, and password reset verification
export const authLimiter = createJsonLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
});

// Extra-strict limit for email-sending endpoints to prevent inbox spam
export const emailActionLimiter = createJsonLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many email requests. Please wait 15 minutes before trying again.',
});

// Prevents order reference number enumeration on public order tracking
export const trackOrderLimiter = createJsonLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many tracking lookups. Please wait a few minutes and try again.',
});

// Checkout/payment endpoint limit (skips HMAC-verified Razorpay webhook retries)
export const paymentsLimiter = createJsonLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many payment requests. Please wait a few minutes and try again.',
  skip: (req) => {
    const url = req.originalUrl ?? '';
    return url.startsWith('/api/payments/razorpay/webhook');
  },
});
