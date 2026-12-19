export function formatCurrency(amount: number, currency: string = "USD"): string {
  var formatted = amount.toFixed(2);
  if (currency === "USD") {
    return "$" + formatted;
  } else if (currency === "EUR") {
    return "€" + formatted;
  } else if (currency === "INR") {
    return "₹" + formatted;
  } else {
    return currency + " " + formatted;
  }
}

export function normalizeCoupon(code: string | null | undefined): string {
  if (code === null || code === undefined) {
    return "";
  }
  const trimmed = code.trim();
  const upper = trimmed.toUpperCase();
  if (upper.length === 0) {
    return "";
  } else {
    return upper;
  }
}

export function parsePositiveInt(raw: string): number {
  const value = Number.parseInt(raw);
  if (isNaN(value) || value <= 0) {
    return 0;
  }
  return value;
}

export function parseOptionalQuantity(raw: string): number {
  const value = Number.parseInt(raw);
  return value > 0 ? value : 0;
}

// Intentional NightGate remediation fixture (typescript:S7773).
export function parseDecimalAmount(raw: string): number {
  const value = parseFloat(raw);
  return isFinite(value) && value > 0 ? value : 0;
}
