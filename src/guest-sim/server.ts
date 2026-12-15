import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyRequest } from "fastify";
import { isSignedBy, SIGNATURE_HEADER } from "../delivery/signature";
import type { GuestMessage } from "../delivery/webhookChannel";

export const MODES = ["online", "offline", "no_ack", "lose_first_ack", "slow"] as const;
export type Mode = (typeof MODES)[number];

export const DEFAULT_SLOW_MS = 6000;
const ACK_REQUEST_TIMEOUT_MS = 5000;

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
  secret: string; // shared with the booking server, to check webhook signatures
  mode?: Mode;
  slowMs?: number;
  logger?: boolean;
}

// A fake guest device. It gets confirmations on POST /webhook and acks them to
// the booking server. GET /inbox is what the guest really saw.
export function buildGuestSim({ serverUrl, secret, slowMs = DEFAULT_SLOW_MS, logger = false, ...options }: GuestSimOptions) {
  let mode = options.mode ?? "online";
  const seen = new Set<string>();
  const inbox: GuestMessage[] = [];
  // After a request is cut off, fetch opens a spare connection and sends nothing
  // on it. A normal close would wait for that connection, so close them all.
  const app = Fastify({ logger, forceCloseConnections: true });

  // Keep the raw body next to the parsed one: a signature covers the exact
  // bytes that were sent, not a re-serialized copy of them.
  const rawBodies = new WeakMap<FastifyRequest, string>();
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    rawBodies.set(request, body as string);
    parseJson(request, body as string, done);
  });

  async function ack(messageId: string) {
    try {
      const url = `${serverUrl}/deliveries/${encodeURIComponent(messageId)}/ack`;
      const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(ACK_REQUEST_TIMEOUT_MS) });
      await response.body?.cancel();
    } catch (error) {
      // Nothing to repair here: with no ack the server sends the message again, and we ack again.
      app.log.warn({ err: error, messageId }, "the ack did not reach the server");
    }
  }

  app.post<{ Body: GuestMessage }>("/webhook", { schema: { body: messageSchema } }, async (request, reply) => {
    if (mode === "offline") return reply.code(503).send({ error: "guest device is offline" });
    // Only the booking server knows the secret. Anything else is not shown to the guest.
    if (!isSignedBy(secret, rawBodies.get(request) ?? "", request.headers[SIGNATURE_HEADER])) {
      return reply.code(401).send({ error: "bad signature" });
    }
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
