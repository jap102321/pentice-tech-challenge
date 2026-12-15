import { randomInt } from "node:crypto";

// Exponential backoff with full jitter: random delays, so failed deliveries don't all come back at once.
export function backoffMs(attempts: number, baseMs: number, capMs: number): number {
  const ceiling = Math.floor(Math.min(capMs, baseMs * 2 ** (attempts - 1)));
  return randomInt(ceiling + 1);
}
