import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Config } from "./config";
import { generateCode, parseCode } from "./domain/code";
import type { BookingStore } from "./store/BookingStore";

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
  const app = Fastify({ logger: deps.logger ?? false });

  // global: false, so only routes that ask for a limit get one.
  await app.register(rateLimit, { global: false });

  app.post<{ Body: { reservationId: string; guest: string } }>(
    "/bookings",
    { schema: { body: bookingBodySchema } },
    async (request, reply) => {
      const { reservationId, guest } = request.body;

      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const result = await store.createBooking({ code: newCode(), reservationId, guest, createdAt: now() });
        if (result.ok) return reply.code(202).send({ reservationId, status: "pending_delivery" });

        if (result.conflict === "reservationId") {
          // Seen this reservation before. A retry of the same request gets the
          // same answer and no new code. A different payload is a conflict.
          if (result.existing.guest !== guest) {
            throw httpError(409, "This reservationId already exists with a different guest");
          }
          return reply.code(200).send({ reservationId, status: "pending_delivery" });
        }
        // The code is taken: loop and try another one.
      }
      throw httpError(500, "Could not generate a free confirmation code");
    },
  );

  // 5-char codes can be guessed, so this is the only rate limited route.
  app.get<{ Params: { code: string } }>(
    "/:code",
    { config: { rateLimit: { max: config.rateLimitMax, timeWindow: "1 minute" } } },
    async (request) => {
      const code = parseCode(request.params.code);
      if (!code) throw httpError(400, "A code is 5 letters or digits");

      const booking = await store.getByCode(code);
      if (!booking) throw httpError(404, "No booking with this code");

      return {
        code: booking.code,
        reservationId: booking.reservationId,
        guest: config.maskGuestContact ? maskContact(booking.guest) : booking.guest,
        createdAt: new Date(booking.createdAt).toISOString(),
      };
    },
  );

  return app;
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
