import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";

export const MODES = ["online", "offline", "no_ack", "lose_first_ack", "slow"] as const;
export type Mode = (typeof MODES)[number];

interface Message {
  messageId: string;
  confirmationCode: string;
  reservationId: string;
}

const messageSchema = {
  type: "object",
  required: ["messageId", "confirmationCode", "reservationId"],
  properties: {
    messageId: { type: "string" },
    confirmationCode: { type: "string" },
    reservationId: { type: "string" },
  },
} as const;

export interface GuestSimOptions {
  serverUrl: string; // where the acks go
  mode?: Mode;
  slowMs?: number;
  logger?: boolean;
}

// A fake guest device. It gets confirmations on POST /webhook and acks them to
// the booking server. GET /inbox is what the guest really saw.
export function buildGuestSim({ serverUrl, slowMs = 6000, logger = false, ...options }: GuestSimOptions) {
  let mode = options.mode ?? "online";
  const seen = new Set<string>();
  const inbox: Message[] = [];
  const app = Fastify({ logger });

  async function ack(messageId: string) {
    try {
      const url = `${serverUrl}/deliveries/${encodeURIComponent(messageId)}/ack`;
      const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
    } catch (error) {
      // Nothing to repair here: with no ack the server sends the message again, and we ack again.
      app.log.warn({ err: error, messageId }, "the ack did not reach the server");
    }
  }

  app.post<{ Body: Message }>("/webhook", { schema: { body: messageSchema } }, async (request, reply) => {
    if (mode === "offline") return reply.code(503).send({ error: "guest device is offline" });
    if (mode === "slow") await sleep(slowMs);

    const message = request.body;
    // The server delivers at least once, so the same messageId can come again.
    // The guest sees it only the first time. A repeat is still acked, because
    // it means the server never got the first ack.
    const duplicate = seen.has(message.messageId);
    if (!duplicate) {
      seen.add(message.messageId);
      inbox.push(message);
    }

    const ackIsLost = mode === "no_ack" || (mode === "lose_first_ack" && !duplicate);
    // Not awaited: the ack is its own request, after this one is answered.
    if (!ackIsLost) setImmediate(() => void ack(message.messageId));
    return { received: true };
  });

  app.post<{ Body: { mode: Mode } }>(
    "/admin/mode",
    { schema: { body: { type: "object", required: ["mode"], properties: { mode: { enum: MODES } } } } },
    async (request) => {
      mode = request.body.mode;
      return { mode };
    },
  );

  app.get("/inbox", async () => inbox);

  return app;
}

// Runs only when this file is started directly (npm run guest), not when a test imports it.
if (import.meta.main) {
  const mode = (process.env.GUEST_MODE ?? "online") as Mode;
  if (!MODES.includes(mode)) throw new Error(`GUEST_MODE must be one of: ${MODES.join(", ")}`);

  const guest = buildGuestSim({
    serverUrl: process.env.SERVER_URL ?? "http://localhost:3000",
    mode,
    slowMs: Number(process.env.GUEST_SLOW_MS ?? 6000),
    logger: true,
  });
  await guest.listen({ port: Number(process.env.GUEST_PORT ?? 4000) });
}
