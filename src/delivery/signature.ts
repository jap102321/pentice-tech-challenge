import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-signature";

// Only for local runs, so `npm run dev` and `npm run guest` work with no setup.
export const DEV_WEBHOOK_SECRET = "dev-only-secret";

// HMAC-SHA256 of the exact body that goes on the wire.
export function sign(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function isSignedBy(secret: string, body: string, signature: unknown): boolean {
  if (typeof signature !== "string") return false;
  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(signature);
  // Constant-time compare, so the answer's timing says nothing about the right
  // signature. timingSafeEqual throws on different lengths, so check that first.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
