import { DEV_WEBHOOK_SECRET } from "./delivery/signature";

export interface Config {
  port: number;
  store: "file" | "memory";
  storeFile: string;
  rateLimitMax: number; // GET /:code requests per minute, per IP
  maskGuestContact: boolean;
  guestSmsUrl: string;
  guestEmailUrl: string;
  webhookSecret: string; // the guest device needs the same one
  workerIntervalMs: number;
  ackTimeoutMs: number; // the lease: the only deadline of an attempt, from the claim to the ack
  backoffBaseMs: number;
  backoffCapMs: number;
}

// Reads only environment variables. Tests pass their own.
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
    guestSmsUrl: env.GUEST_SMS_URL ?? "http://localhost:4000/sms",
    guestEmailUrl: env.GUEST_EMAIL_URL ?? "http://localhost:4000/email",
    webhookSecret: readSecret(env),
    workerIntervalMs: readNumber(env, "WORKER_INTERVAL_MS", 500, 10),
    ackTimeoutMs: readNumber(env, "ACK_TIMEOUT_MS", 5000, 100),
    backoffBaseMs,
    backoffCapMs: readNumber(env, "BACKOFF_CAP_MS", 60_000, backoffBaseMs), // never below the base
  };
}

// The longest wait a Node timer can do. Above it, the timer fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

// Fails at startup on a bad value, instead of running with NaN or a useless number.
export function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max = MAX_TIMER_MS): number {
  const raw = env[name] ?? fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return value;
}

// An empty secret would sign every webhook with a key that anyone can guess.
export function readSecret(env: NodeJS.ProcessEnv): string {
  const secret = env.WEBHOOK_SECRET ?? DEV_WEBHOOK_SECRET;
  if (secret.trim() === "") throw new Error("WEBHOOK_SECRET must not be empty");
  return secret;
}
