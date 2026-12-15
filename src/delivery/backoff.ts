import { randomInt } from "node:crypto";

// Exponential backoff with full jitter: a random delay between 0 and
// min(cap, base * 2^(attempts - 1)). The jitter spreads the retries out, so
// many failed deliveries don't all come back at the same moment.
export function backoffMs(attempts: number, baseMs: number, capMs: number): number {
  const ceiling = Math.floor(Math.min(capMs, baseMs * 2 ** (attempts - 1)));
  return randomInt(ceiling + 1);
}
