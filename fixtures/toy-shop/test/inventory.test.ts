import { test } from "node:test";
import assert from "node:assert/strict";
import { Inventory } from "../src/inventory.ts";

test("restock adds to existing stock", () => {
  const inv = new Inventory();
  inv.restock("APL", 5);
  inv.restock("APL", 3);
  assert.equal(inv.available("APL"), 8);
});

test("can fulfil when enough stock", () => {
  const inv = new Inventory();
  inv.restock("APL", 5);
  assert.equal(inv.canFulfil("APL", 3), true);
  assert.equal(inv.canFulfil("APL", 6), false);
});

test("can fulfil exactly the remaining stock", () => {
  const inv = new Inventory();
  inv.restock("APL", 5);
  assert.equal(inv.canFulfil("APL", 5), true);
});
