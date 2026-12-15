import { readNumber, readSecret } from "../config";
import { buildGuestSim, DEFAULT_SLOW_MS, MODES, type Mode } from "./server";

const { env } = process;
const mode = (env.GUEST_MODE ?? "online") as Mode;
if (!MODES.includes(mode)) throw new Error(`GUEST_MODE must be one of: ${MODES.join(", ")}`);

const guest = buildGuestSim({
  serverUrl: env.SERVER_URL ?? "http://localhost:3000",
  secret: readSecret(env),
  mode,
  slowMs: readNumber(env, "GUEST_SLOW_MS", DEFAULT_SLOW_MS, 1),
  logger: true,
});
await guest.listen({ port: readNumber(env, "GUEST_PORT", 4000, 1, 65_535) });
