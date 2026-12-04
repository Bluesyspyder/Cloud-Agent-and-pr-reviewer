import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPrice } from "../src/format.ts";

test("formats whole dollars with two decimals", () => {
  assert.equal(formatPrice(1000), "$10.00");
});

test("formats cents", () => {
  assert.equal(formatPrice(1050), "$10.50");
  assert.equal(formatPrice(5), "$0.05");
});

test("formats negative amounts", () => {
  assert.equal(formatPrice(-250), "-$2.50");
});
