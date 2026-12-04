/** Format an amount in cents as US dollars, e.g. 1050 -> "$10.50". */
export function formatPrice(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const dollars = Math.abs(cents) / 100;
  return `${sign}$${dollars}`;
}
