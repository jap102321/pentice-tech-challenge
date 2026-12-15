import { randomUUID } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Config } from "./config";
import { generateCode, parseCode } from "./domain/code";
import type { Booking, BookingStore, Delivery } from "./store/BookingStore";

const MAX_CODE_ATTEMPTS = 10;

const bookingBodySchema = {
  type: "object",
  required: ["reservationId", "guest"],
  properties: {
    reservationId: { type: "string", minLength: 1, maxLength: 100 },
    guest: { type: "string", minLength: 1, maxLength: 320 },
  },
} as const;

export interface AppDeps {
  config: Config;
  store: BookingStore;
  now?: () => number;
  generateCode?: () => string;
  logger?: boolean;
}

// Builds the app without listening, so tests can call it with app.inject().
export async function buildApp(deps: AppDeps) {
  const { config, store, now = Date.now, generateCode: newCode = generateCode } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    // Fastify adds a HEAD route to every GET route, and the rate limiter counts
    // it apart. HEAD /:code would be a second budget for guessing codes.
    exposeHeadRoutes: false,
    // By default Fastify turns a number or a boolean in the body into a string.
    // A field with the wrong type should be a 400, not a quiet conversion.
    ajv: { customOptions: { coerceTypes: false } },
  });

  // global: false, so only routes that ask for a limit get one.
  await app.register(rateLimit, { global: false });

  app.post<{ Body: { reservationId: string; guest: string } }>(
    "/bookings",
    { schema: { body: bookingBodySchema } },
    async (request, reply) => {
      const { reservationId, guest } = request.body;

      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const booking: Booking = { code: newCode(), reservationId, guest, createdAt: now() };
        // Outbox: the booking and its delivery are saved in one atomic write.
        // This handler never sends anything, the delivery worker picks it up.
        const result = await store.createBooking(booking, pendingDelivery(booking));
        if (result.ok) return reply.code(202).send({ reservationId, status: "pending_delivery" });

        if (result.conflict === "reservationId") {
          // Seen this reservation before. A retry of the same request gets the
          // current status and no new code. A different payload is a conflict.
          const { existing } = result;
          if (existing.booking.guest !== guest) {
            throw httpError(409, "This reservationId already exists with a different guest");
          }
          const status = existing.delivery.status === "delivered" ? "delivered" : "pending_delivery";
          return reply.code(200).send({ reservationId, status });
        }
        // The code is taken: loop and try another one.
      }
      throw httpError(500, "Could not generate a free confirmation code");
    },
  );

  // The guest device calls this when it has the message. Acking twice is fine.
  // There is no auth: the messageId is a random UUID, so it can't be guessed.
  app.post<{ Params: { messageId: string } }>("/deliveries/:messageId/ack", async (request) => {
    const { messageId } = request.params;
    if (!(await store.ackDelivery(messageId, now()))) throw httpError(404, "No delivery with this messageId");
    request.log.info({ messageId }, "delivery acked");
    return { messageId, status: "delivered" };
  });

  // Where a delivery stands. Like the ack, the only key is the messageId. The
  // confirmation code is left out: it only travels to the guest.
  app.get<{ Params: { messageId: string } }>("/deliveries/:messageId", async (request) => {
    const delivery = await store.getDelivery(request.params.messageId);
    if (!delivery) throw httpError(404, "No delivery with this messageId");
    return {
      messageId: delivery.messageId,
      reservationId: delivery.reservationId,
      status: delivery.status,
      attempts: delivery.attempts,
      lastError: delivery.lastError,
      createdAt: iso(delivery.createdAt),
      deliveredAt: iso(delivery.deliveredAt),
    };
  });

  // 5-char codes can be guessed, so this is the only rate limited route.
  app.get<{ Params: { code: string } }>(
    "/:code",
    { config: { rateLimit: { max: config.rateLimitMax, timeWindow: "1 minute" } } },
    async (request) => {
      const code = parseCode(request.params.code);
      if (!code) throw httpError(400, "A code is 5 letters or digits");

      const record = await store.getByCode(code);
      if (!record) throw httpError(404, "No booking with this code");

      const { booking, delivery } = record;
      return {
        code: booking.code,
        reservationId: booking.reservationId,
        guest: config.maskGuestContact ? maskContact(booking.guest) : booking.guest,
        createdAt: iso(booking.createdAt),
        delivery: { status: delivery.status, attempts: delivery.attempts, deliveredAt: iso(delivery.deliveredAt) },
      };
    },
  );

  return app;
}

function pendingDelivery(booking: Booking): Delivery {
  return {
    messageId: randomUUID(),
    code: booking.code,
    reservationId: booking.reservationId,
    guest: booking.guest,
    status: "pending",
    attempts: 0,
    nextAttemptAt: booking.createdAt, // due at once
    leaseUntil: null,
    lastError: null,
    createdAt: booking.createdAt,
    deliveredAt: null,
  };
}

// Times are stored as epoch ms and shown as ISO strings.
function iso(time: number | null) {
  return time === null ? null : new Date(time).toISOString();
}

// Fastify turns an error with a statusCode into a JSON reply with that status.
function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

// "ana@example.com" -> "a***@example.com". Without an "@" only the first character is kept.
function maskContact(contact: string): string {
  const at = contact.lastIndexOf("@");
  return contact.slice(0, 1) + "***" + (at > 0 ? contact.slice(at) : "");
}
