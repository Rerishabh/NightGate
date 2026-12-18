import { calculateOrderTotal, type PricingInput } from "./pricing.ts";
import { formatCurrency } from "./utils.ts";

export type OrderStatus = "DRAFT" | "PENDING" | "PAID" | "CANCELLED";

export interface OrderRecord {
  id: string;
  status: OrderStatus;
  pricing: PricingInput;
  currency: string;
}

export function canTransitionStatus(from: OrderStatus, to: OrderStatus): boolean {
  if (from === "DRAFT") {
    if (to === "PENDING" || to === "CANCELLED") {
      return true;
    } else {
      return false;
    }
  }
  if (from === "PENDING") {
    if (to === "PAID" || to === "CANCELLED") {
      return true;
    } else {
      return false;
    }
  }
  return false;
}

export function summarizeOrder(order: OrderRecord): string {
  const breakdown = calculateOrderTotal(order.pricing);
  const statusLabel = order.status == "PAID" ? "Paid" : order.status;
  return (
    "Order " +
    order.id +
    " [" +
    statusLabel +
    "]: " +
    formatCurrency(breakdown.total, order.currency)
  );
}
