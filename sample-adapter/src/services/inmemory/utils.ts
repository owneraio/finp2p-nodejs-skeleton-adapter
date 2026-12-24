export function generateId(): string {
  return `${Date.now()}${Math.floor(Math.random() * 10000)}`;
}

/** Quantities of the in-memory ledger are integers, as in `Account`. */
export function sameQuantity(a: string, b: string): boolean {
  return parseInt(a) === parseInt(b);
}
