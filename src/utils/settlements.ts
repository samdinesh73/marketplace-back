export const SETTLEMENT_HOLD_DAYS = 3;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function getSettlementCutoffDate(now: Date = new Date()): Date {
  return new Date(now.getTime() - SETTLEMENT_HOLD_DAYS * MS_PER_DAY);
}

export function getSettlementEligibleDate(orderCreatedAt: Date): Date {
  return new Date(orderCreatedAt.getTime() + SETTLEMENT_HOLD_DAYS * MS_PER_DAY);
}

export function generateSettlementRef(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `STL-${datePart}-${rand}`;
}
