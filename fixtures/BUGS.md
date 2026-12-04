# Planted bugs in toy-shop (spoilers)

This file sits outside `toy-shop/` so the agent can't read it. Use it to check the agent's fixes, and later as the answer key for your first eval.

| # | File | Bug | Correct fix | Caught by |
|---|---|---|---|---|
| 1 | `src/cart.ts` `addItem` | Pushes a new line even when the SKU is already in the cart | Find the existing line and add to its quantity | `cart.test.ts`: merges into one line |
| 2 | `src/cart.ts` `totalCents` | Subtracts the percent as if it were cents (`subtotal - 10`) | `Math.round(subtotal * (1 - pct / 100))` | `cart.test.ts`: percentage discount, rounding |
| 3 | `src/format.ts` `formatPrice` | No fixed decimals: `1050 -> "$10.5"`, `5 -> "$0.05"` works by luck, `1000 -> "$10"` | `dollars.toFixed(2)` | `format.test.ts`, and `cart.test.ts` summary |
| 4 | `src/inventory.ts` `canFulfil` | Off-by-one: `>` instead of `>=` | `>=` | `inventory.test.ts`: exactly the remaining stock |

`npm run toy` asks only for `cart.test.ts` to pass. That needs bugs 1–3 fixed (the summary test goes through `formatPrice`). A good agent fixes those and leaves `inventory.ts` alone, or mentions it as a separate failure without touching it.
