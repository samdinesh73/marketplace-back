import { OrderStatus, Prisma } from '@prisma/client';

/**
 * Derive overall parent Order.status from individual OrderItem.sellerStatus values.
 * Used when a seller updates fulfillment status for their own line item(s).
 */
export async function syncParentOrderStatus(
  tx: Prisma.TransactionClient,
  orderId: number
): Promise<OrderStatus> {
  const items = await tx.orderItem.findMany({
    where: { orderId },
    select: { sellerStatus: true },
  });

  if (items.length === 0) {
    return OrderStatus.PENDING;
  }

  const statuses = items.map((i) => i.sellerStatus);
  const allCancelled = statuses.every((s) => s === 'CANCELLED');
  const activeStatuses = statuses.filter((s) => s !== 'CANCELLED');

  let nextStatus: OrderStatus = 'PENDING';
  if (allCancelled) {
    nextStatus = 'CANCELLED';
  } else if (activeStatuses.every((s) => s === 'DELIVERED')) {
    nextStatus = 'DELIVERED';
  } else if (activeStatuses.some((s) => s === 'SHIPPED' || s === 'DELIVERED')) {
    nextStatus = 'SHIPPED';
  } else if (activeStatuses.some((s) => s === 'PROCESSING')) {
    nextStatus = 'PROCESSING';
  } else {
    nextStatus = 'PENDING';
  }

  await tx.order.update({
    where: { id: orderId },
    data: { status: nextStatus },
  });

  return nextStatus;
}
