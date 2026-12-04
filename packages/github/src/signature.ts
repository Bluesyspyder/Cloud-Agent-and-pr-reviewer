import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify a GitHub webhook's X-Hub-Signature-256 header.
 *
 * GitHub computes HMAC-SHA256(secret, raw request body) and sends it as
 * "sha256=<hex>". We recompute it from the exact bytes we received and compare.
 * If they match, the request really came from GitHub (only GitHub and we know
 * the secret) and the body wasn't modified on the way.
 *
 * Two details that matter:
 *  - Use the RAW body bytes. Parsing JSON and re-serialising it changes
 *    whitespace/key order and the signature no longer matches.
 *  - Compare with timingSafeEqual, not ===. A normal string comparison stops
 *    at the first differing character, and the time that takes leaks how many
 *    leading characters an attacker guessed right.
 */
export function verifySignature(secret: string, rawBody: Buffer | string, header: string | undefined | null): boolean {
  if (!secret) throw new Error("Webhook secret is empty; refusing to accept any webhook.");
  if (!header?.startsWith("sha256=")) return false;

  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const received = Buffer.from(header, "utf8");
  // timingSafeEqual throws on different lengths; a length mismatch is simply "no".
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** Produce a signature header, for tests and for replaying recorded webhooks. */
export function signPayload(secret: string, rawBody: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
}
