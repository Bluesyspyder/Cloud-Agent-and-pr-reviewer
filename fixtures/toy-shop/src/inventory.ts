export class Inventory {
  private stock = new Map<string, number>();

  restock(sku: string, quantity: number): void {
    this.stock.set(sku, (this.stock.get(sku) ?? 0) + quantity);
  }

  available(sku: string): number {
    return this.stock.get(sku) ?? 0;
  }

  /** True if `quantity` units of `sku` can be shipped right now. */
  canFulfil(sku: string, quantity: number): boolean {
    return this.available(sku) > quantity;
  }
}
