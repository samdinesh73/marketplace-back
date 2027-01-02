import nodemailer, { Transporter } from 'nodemailer';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';

let cachedTransporter: Transporter | null = null;

function isSmtpConfigured(): boolean {
  return Boolean(env.smtpHost && env.smtpUser && env.smtpPass);
}

function getTransporter(): Transporter | null {
  if (!isSmtpConfigured()) return null;
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpSecure,
      auth: {
        user: env.smtpUser,
        pass: env.smtpPass,
      },
    });
  }
  return cachedTransporter;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildLayout(params: {
  storeName: string;
  heading: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footerNote?: string;
}): string {
  const button =
    params.ctaLabel && params.ctaUrl
      ? `<div style="margin:24px 0;">
           <a href="${escapeHtml(params.ctaUrl)}" style="display:inline-block;background:#0f1c2e;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 24px;border-radius:8px;">
             ${escapeHtml(params.ctaLabel)}
           </a>
         </div>
         <p style="font-size:12px;color:#64748b;word-break:break-all;margin:0 0 16px;">
           Or copy this link into your browser:<br />
           <a href="${escapeHtml(params.ctaUrl)}" style="color:#ea580c;">${escapeHtml(params.ctaUrl)}</a>
         </p>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
            <tr>
              <td style="background:#0f1c2e;padding:20px 28px;">
                <p style="margin:0;font-size:16px;font-weight:700;color:#ffffff;letter-spacing:0.3px;">${escapeHtml(params.storeName)}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:28px;">
                <h1 style="margin:0 0 14px;font-size:22px;font-weight:700;color:#0f172a;">${escapeHtml(params.heading)}</h1>
                ${params.bodyHtml}
                ${button}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
                ${escapeHtml(params.footerNote ?? `This is an automated message from ${params.storeName}.`)}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

async function getStoreBranding(): Promise<{ storeName: string; currencySymbol: string }> {
  try {
    const setting = await prisma.storeSetting.findUnique({
      where: { id: 1 },
      select: { storeName: true, currencySymbol: true },
    });
    return {
      storeName: setting?.storeName ?? 'Veloce Marketplace',
      currencySymbol: setting?.currencySymbol ?? '₹',
    };
  } catch {
    return { storeName: 'Veloce Marketplace', currencySymbol: '₹' };
  }
}

export async function sendMailSafely(params: {
  to: string;
  subject: string;
  html: string;
  text: string;
  previewLink?: string;
}): Promise<boolean> {
  const transporter = getTransporter();
  if (!transporter) {
    console.info(
      `[Email Dev Preview] SMTP not configured — would send to <${params.to}>\n` +
        `  Subject: ${params.subject}\n` +
        (params.previewLink ? `  Link: ${params.previewLink}\n` : '')
    );
    return false;
  }

  try {
    await transporter.sendMail({
      from: env.mailFrom,
      to: params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
    });
    return true;
  } catch (err) {
    console.error('[Email Send Error]', {
      to: params.to,
      subject: params.subject,
      error: err instanceof Error ? err.message : err,
    });
    return false;
  }
}

export async function sendVerificationEmail(params: {
  to: string;
  name: string;
  token: string;
}): Promise<void> {
  const { storeName } = await getStoreBranding();
  const verifyUrl = `${env.frontendUrl.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(params.token)}`;
  const subject = `Verify your email — ${storeName}`;
  const html = buildLayout({
    storeName,
    heading: 'Verify your email address',
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(params.name)},</p>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Welcome to ${escapeHtml(storeName)}! Please confirm your email address to keep your account secure and receive order updates.</p>
      <p style="margin:0;font-size:13px;color:#64748b;">This link expires in 24 hours.</p>
    `,
    ctaLabel: 'Verify Email',
    ctaUrl: verifyUrl,
  });
  await sendMailSafely({
    to: params.to,
    subject,
    html,
    text: `Hi ${params.name},\n\nVerify your email for ${storeName}:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
    previewLink: verifyUrl,
  });
}

export async function sendPasswordResetEmail(params: {
  to: string;
  name: string;
  token: string;
}): Promise<void> {
  const { storeName } = await getStoreBranding();
  const resetUrl = `${env.frontendUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(params.token)}`;
  const subject = `Reset your password — ${storeName}`;
  const html = buildLayout({
    storeName,
    heading: 'Reset your password',
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(params.name)},</p>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">We received a request to reset your ${escapeHtml(storeName)} password. Click the button below to choose a new password.</p>
      <p style="margin:0;font-size:13px;color:#64748b;">This link expires in 60 minutes. If you didn&apos;t request this, you can safely ignore this email.</p>
    `,
    ctaLabel: 'Reset Password',
    ctaUrl: resetUrl,
  });
  await sendMailSafely({
    to: params.to,
    subject,
    html,
    text: `Hi ${params.name},\n\nReset your password for ${storeName}:\n${resetUrl}\n\nThis link expires in 60 minutes. If you did not request this, ignore this email.`,
    previewLink: resetUrl,
  });
}

export async function sendOrderConfirmationEmail(orderId: number): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { name: true, email: true } },
        items: true,
      },
    });
    if (!order) return;

    const { storeName, currencySymbol } = await getStoreBranding();
    const orderUrl = `${env.frontendUrl.replace(/\/$/, '')}/orders/${encodeURIComponent(order.orderNumber)}`;

    const rowsHtml = order.items
      .map(
        (item) => `
          <tr>
            <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:13px;">
              <strong>${escapeHtml(item.productName)}</strong>${item.variantName ? ` <span style="color:#64748b;">(${escapeHtml(item.variantName)})</span>` : ''}<br />
              <span style="color:#64748b;">Qty: ${item.quantity}</span>
            </td>
            <td align="right" style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:13px;font-weight:600;white-space:nowrap;">
              ${escapeHtml(currencySymbol)}${Number(item.lineTotal).toFixed(2)}
            </td>
          </tr>`
      )
      .join('');

    const html = buildLayout({
      storeName,
      heading: `Order Confirmed — ${order.orderNumber}`,
      bodyHtml: `
        <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(order.user.name)}, thank you for shopping with ${escapeHtml(storeName)}!</p>
        <p style="margin:0 0 16px;font-size:13px;color:#475569;">Payment Method: <strong>${escapeHtml(order.paymentMethod)}</strong> &bull; Status: <strong>${escapeHtml(order.paymentStatus)}</strong></p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:12px 0;">
          ${rowsHtml}
          <tr>
            <td style="padding:12px 0 0;font-size:15px;font-weight:700;">Total</td>
            <td align="right" style="padding:12px 0 0;font-size:15px;font-weight:700;color:#ea580c;">
              ${escapeHtml(currencySymbol)}${Number(order.total).toFixed(2)}
            </td>
          </tr>
        </table>
      `,
      ctaLabel: 'View Order',
      ctaUrl: orderUrl,
    });

    await sendMailSafely({
      to: order.user.email,
      subject: `Order confirmed: ${order.orderNumber} — ${storeName}`,
      html,
      text: `Hi ${order.user.name},\n\nYour order ${order.orderNumber} is confirmed!\nTotal: ${currencySymbol}${Number(order.total).toFixed(2)}\nView order: ${orderUrl}`,
      previewLink: orderUrl,
    });
  } catch (err) {
    console.error('[Order Confirmation Email Error]', err);
  }
}

export async function sendOrderStatusEmail(params: {
  orderId: number;
  status: string;
}): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: params.orderId },
      include: {
        user: { select: { name: true, email: true } },
        items: {
          select: {
            productName: true,
            courierName: true,
            trackingNumber: true,
            trackingUrl: true,
            estimatedDelivery: true,
          },
        },
      },
    });
    if (!order) return;

    const { storeName } = await getStoreBranding();
    const orderUrl = `${env.frontendUrl.replace(/\/$/, '')}/orders/${encodeURIComponent(order.orderNumber)}`;

    const statusCopy: Record<string, { title: string; body: string }> = {
      PROCESSING: {
        title: 'Your order is being prepared',
        body: 'The seller is packing your items and getting them ready for dispatch.',
      },
      SHIPPED: {
        title: 'Your order has shipped!',
        body: 'Your package is on the way. You can track progress from your order details page.',
      },
      DELIVERED: {
        title: 'Your order was delivered',
        body: 'We hope you love your purchase! Feel free to leave a review on your order items.',
      },
      CANCELLED: {
        title: 'Your order has been cancelled',
        body:
          order.paymentStatus === 'REFUNDED'
            ? 'Your refund has been initiated back to your original payment method.'
            : 'If you have any questions, please reach out to our support team.',
      },
    };

    const copy = statusCopy[params.status] ?? {
      title: `Order status updated: ${params.status}`,
      body: `Your order ${order.orderNumber} is now ${params.status}.`,
    };

    const trackedItems = order.items.filter(
      (i) => i.courierName || i.trackingNumber || i.estimatedDelivery
    );
    const trackingHtml =
      trackedItems.length > 0
        ? `<div style="margin:16px 0;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:13px;">
            <p style="margin:0 0 8px;font-weight:700;color:#0f172a;">Shipment Tracking</p>
            ${trackedItems
              .map(
                (i) => `
                  <p style="margin:4px 0;color:#334155;">
                    <strong>${escapeHtml(i.productName)}</strong>:
                    ${i.courierName ? ` ${escapeHtml(i.courierName)}` : ''}
                    ${i.trackingNumber ? ` — Tracking #<strong>${escapeHtml(i.trackingNumber)}</strong>` : ''}
                    ${i.estimatedDelivery ? ` (ETA: ${escapeHtml(new Date(i.estimatedDelivery).toDateString())})` : ''}
                    ${i.trackingUrl ? ` <a href="${escapeHtml(i.trackingUrl)}" style="color:#ea580c;">Track package</a>` : ''}
                  </p>`
              )
              .join('')}
          </div>`
        : '';

    const html = buildLayout({
      storeName,
      heading: `${copy.title} (${order.orderNumber})`,
      bodyHtml: `
        <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(order.user.name)},</p>
        <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(copy.body)}</p>
        ${trackingHtml}
        <p style="margin:0;font-size:13px;color:#64748b;">Current status: <strong>${escapeHtml(params.status)}</strong></p>
      `,
      ctaLabel: 'Track Order',
      ctaUrl: orderUrl,
    });

    await sendMailSafely({
      to: order.user.email,
      subject: `${copy.title} — ${order.orderNumber}`,
      html,
      text: `Hi ${order.user.name},\n\n${copy.title}\n${copy.body}\nView order: ${orderUrl}`,
      previewLink: orderUrl,
    });
  } catch (err) {
    console.error('[Order Status Email Error]', err);
  }
}

export async function sendSellerStatusEmail(params: {
  to: string;
  name: string;
  storeName: string;
  status: string;
}): Promise<void> {
  const { storeName: marketplaceName } = await getStoreBranding();
  const dashboardUrl = `${env.frontendUrl.replace(/\/$/, '')}/seller`;

  const isApproved = params.status === 'APPROVED';
  const isSuspended = params.status === 'SUSPENDED';

  const heading = isApproved
    ? `Your seller store "${params.storeName}" is approved!`
    : isSuspended
      ? `Your seller store "${params.storeName}" has been suspended`
      : `Seller application update for "${params.storeName}"`;

  const body = isApproved
    ? 'Great news! Our admin team has approved your seller application. You can now add products, configure coupons, and fulfill orders from your Seller Dashboard.'
    : isSuspended
      ? 'Your seller store is currently suspended and your listings are paused. Please reply or contact marketplace support for assistance.'
      : `Your seller store status is now ${params.status}.`;

  const html = buildLayout({
    storeName: marketplaceName,
    heading,
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(params.name)},</p>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(body)}</p>
    `,
    ctaLabel: isApproved ? 'Open Seller Dashboard' : undefined,
    ctaUrl: isApproved ? dashboardUrl : undefined,
  });

  await sendMailSafely({
    to: params.to,
    subject: heading,
    html,
    text: `Hi ${params.name},\n\n${heading}\n${body}\n${isApproved ? `Dashboard: ${dashboardUrl}` : ''}`,
    previewLink: isApproved ? dashboardUrl : undefined,
  });
}

export async function sendSettlementPayoutEmail(params: {
  sellerId: number;
  settlementRef: string;
  amount: number;
  grossTotal: number;
  commissionTotal: number;
  itemCount: number;
  paymentRef?: string | null;
}): Promise<void> {
  try {
    const seller = await prisma.seller.findUnique({
      where: { id: params.sellerId },
      include: { user: { select: { name: true, email: true } } },
    });
    if (!seller) return;

    const { storeName: marketplaceName, currencySymbol } = await getStoreBranding();
    const settlementsUrl = `${env.frontendUrl.replace(/\/$/, '')}/seller/settlements`;
    const to = seller.supportEmail || seller.user.email;

    const html = buildLayout({
      storeName: marketplaceName,
      heading: `Payout Processed — ${params.settlementRef}`,
      bodyHtml: `
        <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">Hi ${escapeHtml(seller.user.name)},</p>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.6;">Your settlement payout for <strong>${escapeHtml(seller.storeName)}</strong> has been marked as settled.</p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;border:1px solid #e2e8f0;border-radius:10px;padding:12px;">
          <tr><td style="padding:4px 8px;color:#64748b;">Settlement Ref</td><td align="right" style="padding:4px 8px;font-weight:600;">${escapeHtml(params.settlementRef)}</td></tr>
          <tr><td style="padding:4px 8px;color:#64748b;">Items Covered</td><td align="right" style="padding:4px 8px;">${params.itemCount}</td></tr>
          <tr><td style="padding:4px 8px;color:#64748b;">Gross Sales</td><td align="right" style="padding:4px 8px;">${escapeHtml(currencySymbol)}${params.grossTotal.toFixed(2)}</td></tr>
          <tr><td style="padding:4px 8px;color:#64748b;">Platform Commission</td><td align="right" style="padding:4px 8px;">-${escapeHtml(currencySymbol)}${params.commissionTotal.toFixed(2)}</td></tr>
          <tr><td style="padding:8px;border-top:1px solid #e2e8f0;font-weight:700;">Net Payout</td><td align="right" style="padding:8px;border-top:1px solid #e2e8f0;font-weight:700;color:#059669;">${escapeHtml(currencySymbol)}${params.amount.toFixed(2)}</td></tr>
          ${params.paymentRef ? `<tr><td style="padding:4px 8px;color:#64748b;">Payment Ref / UTR</td><td align="right" style="padding:4px 8px;">${escapeHtml(params.paymentRef)}</td></tr>` : ''}
        </table>
      `,
      ctaLabel: 'View Settlements',
      ctaUrl: settlementsUrl,
    });

    await sendMailSafely({
      to,
      subject: `Payout processed: ${currencySymbol}${params.amount.toFixed(2)} (${params.settlementRef})`,
      html,
      text: `Hi ${seller.user.name},\n\nPayout ${params.settlementRef} for ${seller.storeName} has been settled.\nNet Payout: ${currencySymbol}${params.amount.toFixed(2)}\nView: ${settlementsUrl}`,
      previewLink: settlementsUrl,
    });
  } catch (err) {
    console.error('[Settlement Email Error]', err);
  }
}
