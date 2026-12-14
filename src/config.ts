export interface Config {
  port: number;
  rateLimitMax: number; // GET /:code requests per minute, per IP
  maskGuestContact: boolean;
}

// Config comes only from environment variables. Tests pass their own object.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: int(env, "PORT", 3000),
    rateLimitMax: int(env, "RATE_LIMIT_MAX", 30),
    maskGuestContact: env.MASK_GUEST_CONTACT === "true",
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
