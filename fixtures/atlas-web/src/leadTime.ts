/** Lead-time roll-up for supplier purchase orders. */

export interface PurchaseOrder {
  id: string;
  supplier: string;
  promisedDays: number;
  actualDays: number | null;
}

/**
 * Median slip in days across delivered orders.
 *
 * Median rather than mean: one supplier having a catastrophic quarter should
 * not swamp the signal from everyone else, and slip distributions are
 * long-tailed enough that the mean is routinely misleading.
 */
export function medianSlip(orders: PurchaseOrder[]): number | null {
  const slips = orders
    .filter((o): o is PurchaseOrder & { actualDays: number } => o.actualDays !== null)
    .map((o) => o.actualDays - o.promisedDays)
    .sort((a, b) => a - b);

  if (slips.length === 0) return null;

  const mid = Math.floor(slips.length / 2);
  if (slips.length % 2 === 1) return slips[mid]!;
  return (slips[mid - 1]! + slips[mid]!) / 2;
}
