import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateDiscountRate,
  calculateHandlingFee,
  calculateOrderTotal,
  estimateLoyaltyBonus,
} from "../src/pricing.ts";
import {
  canTransitionStatus,
  formatOrderTag,
  isActiveOrder,
  summarizeOrder,
} from "../src/orders.ts";
import {
  formatCurrency,
  normalizeCoupon,
  parseDecimalAmount,
  parsePositiveInt,
} from "../src/utils.ts";

test("calculateDiscountRate caps combined discount at 0.35", () => {
  const rate = calculateDiscountRate("enterprise", 1200, "SAVE20");
  assert.equal(rate, 0.35);
});

test("calculateOrderTotal computes subtotal, discount, tax, and total", () => {
  const result = calculateOrderTotal({
    items: [{ sku: "A1", unitPrice: 100, quantity: 2, taxable: true }],
    customerTier: "standard",
    couponCode: "save10",
    region: "US",
  });
  assert.equal(result.subtotal, 200);
  assert.equal(result.discountAmount, 20);
  assert.equal(result.taxAmount, 14.4);
  assert.equal(result.total, 194.4);
});

test("canTransitionStatus allows valid lifecycle transitions", () => {
  assert.equal(canTransitionStatus("DRAFT", "PENDING"), true);
  assert.equal(canTransitionStatus("PENDING", "PAID"), true);
  assert.equal(canTransitionStatus("PAID", "DRAFT"), false);
});

test("summarizeOrder formats order summary cleanly", () => {
  const summary = summarizeOrder({
    id: "ORD-101",
    status: "PAID",
    currency: "USD",
    pricing: {
      items: [{ sku: "B2", unitPrice: 50, quantity: 1, taxable: false }],
      customerTier: "standard",
      region: "US",
    },
  });
  assert.equal(summary, "Order ORD-101 [Paid]: $50.00");
});

test("utility helpers normalize and format values", () => {
  assert.equal(formatCurrency(12.5, "INR"), "₹12.50");
  assert.equal(normalizeCoupon("  save10 "), "SAVE10");
  assert.equal(parsePositiveInt("42"), 42);
  assert.equal(parsePositiveInt("-5"), 0);
});

test("remediation fixture helpers behave consistently", () => {
  assert.equal(parseDecimalAmount("12.50"), 12.5);
  assert.equal(parseDecimalAmount("-1"), 0);
  assert.equal(parseDecimalAmount("abc"), 0);

  assert.equal(calculateHandlingFee("EU"), 15);
  assert.equal(calculateHandlingFee("IN"), 15);
  assert.equal(calculateHandlingFee("US"), 10);

  assert.equal(estimateLoyaltyBonus("enterprise"), 25);
  assert.equal(estimateLoyaltyBonus("standard"), 0);

  assert.equal(formatOrderTag({ id: "ORD-1", status: "PAID" }), "ORD-1:PAID");
  assert.equal(isActiveOrder({ status: "PAID" }), true);
  assert.equal(isActiveOrder({ status: "CANCELLED" }), false);
});
