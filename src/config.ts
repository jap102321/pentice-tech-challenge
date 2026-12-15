import { DEV_WEBHOOK_SECRET } from "./delivery/signature";

export interface Config {
  port: number;
  store: "file" | "memory";
  storeFile: string;
  rateLimitMax: number; // GET /:code requests per minute, per IP
  maskGuestContact: boolean;
  guestWebhookUrl: string;
  webhookSecret: string; // signs every webhook, the guest device has the same one
  workerIntervalMs: number;
  // The lease: how long one attempt has, from the claim to the ack. The webhook
  // request gets what is left of it, so an attempt has no other deadline.
  ackTimeoutMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
}

// Config comes only from environment variables. Tests pass their own object.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const store = env.STORE ?? "file";
  if (store !== "file" && store !== "memory") throw new Error(`STORE must be "file" or "memory", got "${store}"`);
  const backoffBaseMs = readNumber(env, "BACKOFF_BASE_MS", 1000, 10);

  return {
    port: readNumber(env, "PORT", 3000, 1, 65_535),
    store,
    storeFile: env.STORE_FILE ?? "data/bookings.json",
    rateLimitMax: readNumber(env, "RATE_LIMIT_MAX", 30, 1),
    maskGuestContact: env.MASK_GUEST_CONTACT === "true",
    guestWebhookUrl: env.GUEST_WEBHOOK_URL ?? "http://localhost:4000/webhook",
    webhookSecret: readSecret(env),
    workerIntervalMs: readNumber(env, "WORKER_INTERVAL_MS", 500, 10),
    ackTimeoutMs: readNumber(env, "ACK_TIMEOUT_MS", 5000, 100),
    backoffBaseMs,
    backoffCapMs: readNumber(env, "BACKOFF_CAP_MS", 60_000, backoffBaseMs), // a cap below the base makes no sense
  };
}

// The longest wait a Node timer can do. Anything above it fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

// Fail at startup on a bad value, instead of running with NaN or a useless number.
export function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max = MAX_TIMER_MS): number {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${env[name] ?? fallback}"`);
  }
  return value;
}

// An empty secret would sign every webhook with a key that anyone can guess.
export function readSecret(env: NodeJS.ProcessEnv): string {
  const secret = env.WEBHOOK_SECRET ?? DEV_WEBHOOK_SECRET;
  if (secret.trim() === "") throw new Error("WEBHOOK_SECRET must not be empty");
  return secret;
}
