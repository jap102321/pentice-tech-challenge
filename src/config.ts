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

  return {
    port: int(env, "PORT", 3000),
    store,
    storeFile: env.STORE_FILE ?? "data/bookings.json",
    rateLimitMax: int(env, "RATE_LIMIT_MAX", 30),
    maskGuestContact: env.MASK_GUEST_CONTACT === "true",
    guestWebhookUrl: env.GUEST_WEBHOOK_URL ?? "http://localhost:4000/webhook",
    webhookSecret: env.WEBHOOK_SECRET ?? DEV_WEBHOOK_SECRET,
    workerIntervalMs: int(env, "WORKER_INTERVAL_MS", 500),
    ackTimeoutMs: int(env, "ACK_TIMEOUT_MS", 5000),
    backoffBaseMs: int(env, "BACKOFF_BASE_MS", 1000),
    backoffCapMs: int(env, "BACKOFF_CAP_MS", 60_000),
  };
}

// Fail at startup on a bad value, instead of running with NaN.
function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return value;
}
