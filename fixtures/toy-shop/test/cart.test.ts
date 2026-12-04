import { test } from "node:test";
import assert from "node:assert/strict";
import { Cart } from "../src/cart.ts";

const apple = { sku: "APL", name: "Apple", priceCents: 50, quantity: 1 };
const bread = { sku: "BRD", name: "Bread", priceCents: 325, quantity: 1 };

test("subtotal sums price x quantity", () => {
  const cart = new Cart();
  cart.addItem({ ...apple, quantity: 3 });
  cart.addItem(bread);
  assert.equal(cart.subtotalCents(), 475);
});

test("adding the same SKU twice merges into one line", () => {
  const cart = new Cart();
  cart.addItem(apple);
  cart.addItem({ ...apple, quantity: 2 });
  assert.equal(cart.lines.length, 1);
  assert.equal(cart.lines[0]?.quantity, 3);
});

test("percentage discount", () => {
  const cart = new Cart();
  cart.addItem({ ...bread, quantity: 4 }); // 1300
  assert.equal(cart.totalCents(10), 1170);
  assert.equal(cart.totalCents(0), 1300);
  assert.equal(cart.totalCents(100), 0);
});

test("discount rounds to the nearest cent", () => {
  const cart = new Cart();
  cart.addItem(bread); // 325 * 0.85 = 276.25
  assert.equal(cart.totalCents(15), 276);
});

test("summary shows count and formatted total", () => {
  const cart = new Cart();
  cart.addItem({ ...apple, quantity: 2 });
  cart.addItem({ sku: "MLK", name: "Milk", priceCents: 150, quantity: 1 });
  assert.equal(cart.summary(), "3 items, total $2.50");
});

test("removeItem drops the line", () => {
  const cart = new Cart();
  cart.addItem(apple);
  cart.addItem(bread);
  cart.removeItem("APL");
  assert.deepEqual(cart.lines.map((l) => l.sku), ["BRD"]);
});
