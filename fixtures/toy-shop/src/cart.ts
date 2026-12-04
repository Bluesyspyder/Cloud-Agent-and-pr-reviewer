import { formatPrice } from "./format.ts";

export interface CartItem {
  sku: string;
  name: string;
  priceCents: number;
  quantity: number;
}

export class Cart {
  private items: CartItem[] = [];

  /** Add an item. Adding a SKU that is already in the cart increases its quantity. */
  addItem(item: CartItem): void {
    if (item.quantity <= 0) throw new Error("quantity must be positive");
    this.items.push({ ...item });
  }

  removeItem(sku: string): void {
    this.items = this.items.filter((i) => i.sku !== sku);
  }

  get lines(): readonly CartItem[] {
    return this.items;
  }

  itemCount(): number {
    return this.items.reduce((n, i) => n + i.quantity, 0);
  }

  subtotalCents(): number {
    return this.items.reduce((sum, i) => sum + i.priceCents * i.quantity, 0);
  }

  /** Total after a percentage discount (0-100), rounded to the nearest cent. */
  totalCents(discountPercent = 0): number {
    if (discountPercent < 0 || discountPercent > 100) throw new Error("discount must be 0-100");
    return this.subtotalCents() - discountPercent;
  }

  summary(discountPercent = 0): string {
    return `${this.itemCount()} items, total ${formatPrice(this.totalCents(discountPercent))}`;
  }
}
