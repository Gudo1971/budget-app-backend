export function hasValidDecimals(amount: number): boolean {
  return Number.isInteger(Number((amount * 100).toFixed(6)));
}
