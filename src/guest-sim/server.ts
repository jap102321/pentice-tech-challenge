import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { isSignedBy, SIGNATURE_HEADER } from "../delivery/signature";
import type { GuestMessage } from "../delivery/webhookChannel";
import { type Channel, CHANNELS } from "../domain/contact";

export const MODES = ["online", "offline", "no_ack", "lose_first_ack", "slow"] as const;
export type Mode = (typeof MODES)[number];

export const DEFAULT_SLOW_MS = 6000;
const ACK_REQUEST_TIMEOUT_MS = 5000;

const messageSchema = (channel: Channel) => ({
  type: "object",
  required: ["messageId", "confirmationCode", "reservationId", "channel", "to", "contactVersion"],
  properties: {
    messageId: { type: "string" },
    confirmationCode: { type: "string" },
    reservationId: { type: "string" },
    channel: { const: channel }, // a message on the wrong route is a 400
    to: { type: "string" },
    contactVersion: { type: "integer" },
  },
});

export interface GuestSimOptions {
  serverUrl: string; // where the acks go
  secret: string; // shared with the booking server, to check webhook signatures
  mode?: Mode;
  slowMs?: number;
  logger?: boolean;
}

// A fake guest device: takes confirmations on POST /sms and POST /email, acks them, and shows them on GET /inbox.
export function buildGuestSim({ serverUrl, secret, slowMs = DEFAULT_SLOW_MS, logger = false, ...options }: GuestSimOptions) {
  let mode = options.mode ?? "online";
  const seen = new Set<string>(); // by message and address: the old contact may be someone else, so what it saw does not count for the new one
  const inbox: GuestMessage[] = [];
  // After a cut-off request, fetch opens a spare silent connection. A normal close would wait for it.
  const app = Fastify({ logger, forceCloseConnections: true });

  // The signature covers the exact bytes sent, so keep the raw body next to the parsed one.
  const rawBodies = new WeakMap<FastifyRequest, string>();
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    rawBodies.set(request, body as string);
    parseJson(request, body as string, done);
  });

  async function ack({ messageId, contactVersion }: GuestMessage) {
    try {
      const url = `${serverUrl}/deliveries/${encodeURIComponent(messageId)}/ack`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contactVersion }),
        signal: AbortSignal.timeout(ACK_REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch (error) {
      // Nothing to repair: with no ack the server sends the message again, and we ack again.
      app.log.warn({ err: error, messageId }, "the ack did not reach the server");
    }
  }

  async function receive(request: FastifyRequest<{ Body: GuestMessage }>, reply: FastifyReply) {
    if (mode === "offline") return reply.code(503).send({ error: "guest device is offline" });
    // Only the booking server knows the secret.
    if (!isSignedBy(secret, rawBodies.get(request) ?? "", request.headers[SIGNATURE_HEADER])) {
      return reply.code(401).send({ error: "bad signature" });
    }
    if (mode === "slow") await sleep(slowMs);

    const message = request.body;
    // A repeat is not shown again but still acked: it means the server never got the first ack.
    const key = `${message.messageId} ${message.to}`;
    const duplicate = seen.has(key);
    if (!duplicate) {
      seen.add(key);
      inbox.push(message);
    }

    const ackIsLost = mode === "no_ack" || (mode === "lose_first_ack" && !duplicate);
    // Not awaited: the ack is its own request, after this one is answered.
    if (!ackIsLost) setImmediate(() => void ack(message));
    return { received: true };
  }
  for (const channel of CHANNELS) app.post(`/${channel}`, { schema: { body: messageSchema(channel) } }, receive);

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
