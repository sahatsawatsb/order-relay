import { createHmac, timingSafeEqual } from "node:crypto";

/** Signs a body the way Shopify does: HMAC-SHA256 of the exact bytes, written as base64. */
export function sign(body: Buffer, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64");
}

/** True only if someone who knows the secret signed exactly these bytes. */
export function isSigned(body: Buffer, signature: string, secret: string): boolean {
  const expected = Buffer.from(sign(body, secret));
  const received = Buffer.from(signature);
  // A plain === stops at the first wrong character, and that timing helps someone guess the rest.
  return received.length === expected.length && timingSafeEqual(received, expected);
}
