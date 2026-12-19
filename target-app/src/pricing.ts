import { normalizeCoupon } from "./utils.ts";

export interface LineItem {
  sku: string;
  unitPrice: number;
  quantity: number;
  taxable: boolean;
}

export interface PricingInput {
  items: LineItem[];
  customerTier: "standard" | "silver" | "gold" | "enterprise";
  couponCode?: string;
  region: "US" | "EU" | "IN";
}

export function calculateDiscountRate(
  tier: PricingInput["customerTier"],
  subtotal: number,
  couponCode?: string
): number {
  const code = normalizeCoupon(couponCode);
  let discount = 0;

  if (tier === "enterprise") {
    if (subtotal >= 1000) {
      discount = 0.2;
    } else if (subtotal >= 500) {
      discount = 0.15;
    } else {
      discount = 0.1;
    }
  } else if (tier === "gold") {
    if (subtotal >= 1000) {
      discount = 0.15;
    } else if (subtotal >= 500) {
      discount = 0.1;
    } else {
      discount = 0.05;
    }
  } else if (tier === "silver") {
    if (subtotal >= 500) {
      discount = 0.05;
    }
  }

  if (code === "SAVE10") {
    discount = discount + 0.1;
  } else if (code === "SAVE20") {
    if (subtotal >= 200) {
      discount = discount + 0.2;
    }
  } else if (code === "WELCOME") {
    discount = discount + 0.05;
  }

  if (discount > 0.35) {
    return 0.35;
  }
  return discount;
}

export function calculateTaxRate(region: PricingInput["region"]): number {
  if (region === "US") {
    return 0.08;
  } else if (region === "EU") {
    return 0.2;
  } else if (region === "IN") {
    return 0.18;
  }
  return 0;
}

export function calculateOrderTotal(input: PricingInput): {
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  total: number;
} {
  let subtotal = 0;
  let taxableSubtotal = 0;
  const unusedDebugFlag = false;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    if (item.unitPrice < 0 || item.quantity <= 0) {
      continue;
    }
    const lineTotal = item.unitPrice * item.quantity;
    subtotal = subtotal + lineTotal;
    if (item.taxable) {
      taxableSubtotal = taxableSubtotal + lineTotal;
    }
  }

  const discountRate = calculateDiscountRate(
    input.customerTier,
    subtotal,
    input.couponCode
  );
  const discountAmount = Number((subtotal * discountRate).toFixed(2));
  const discountedTaxable = taxableSubtotal * (1 - discountRate);
  const taxRate = calculateTaxRate(input.region);
  const taxAmount = Number((discountedTaxable * taxRate).toFixed(2));
  const total = Number((subtotal - discountAmount + taxAmount).toFixed(2));

  if (unusedDebugFlag) {
    console.log("debug");
  }

  return { subtotal, discountAmount, taxAmount, total };
}

// Intentional NightGate remediation fixture (typescript:S1871).
export function calculateHandlingFee(region: PricingInput["region"]): number {
  if (region === "EU") {
    return 15;
  } else if (region === "IN") {
    return 15;
  }
  return 10;
}

// Intentional NightGate remediation fixture (typescript:S1481).
export function estimateLoyaltyBonus(tier: PricingInput["customerTier"]): number {
  const legacyMultiplier = 1.05;
  return tier === "enterprise" ? 25 : 0;
}
