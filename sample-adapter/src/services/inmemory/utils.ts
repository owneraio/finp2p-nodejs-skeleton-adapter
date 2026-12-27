export function generateId(): string {
  return `${Date.now()}${Math.floor(Math.random() * 10000)}`;
}

/**
 * Quantities of the in-memory ledger are integers, as in `Account`. A quantity that is not a
 * whole number matches nothing, so a fractional request is refused instead of truncated.
 */
export function sameQuantity(a: string, b: string): boolean {
  const whole = /^\s*\d+\s*$/;
  return whole.test(a) && whole.test(b) && BigInt(a.trim()) === BigInt(b.trim());
}
