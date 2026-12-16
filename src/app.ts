import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Config } from "./config";
import { CODE_RULE, generateCode, parseCode } from "./domain/code";
import { CHANNELS, CONTACT_RULE, type Contact, maskContact, parseContact, sameContact } from "./domain/contact";
import { type Booking, type BookingStore, type Delivery, pendingDelivery } from "./store/BookingStore";

const MAX_CODE_ATTEMPTS = 10;

const MAX_ADDRESS_LENGTH = 320;

// Only the shape. parseContact checks the address.
const contactSchema = {
  type: "object",
  required: ["channel", "address"],
  additionalProperties: false,
  properties: {
    channel: { enum: CHANNELS },
    address: { type: "string", maxLength: MAX_ADDRESS_LENGTH },
  },
} as const;

const bookingBodySchema = {
  type: "object",
  required: ["reservationId", "guest"],
  additionalProperties: false, // a field we don't save must be a 400, not lost in silence
  properties: {
    // No white space at either end: " R123" is a typo, not another reservation.
    reservationId: { type: "string", maxLength: 100, pattern: "^\\S([\\s\\S]*\\S)?$" },
    guest: { anyOf: [{ type: "string", maxLength: MAX_ADDRESS_LENGTH }, contactSchema] }, // the string is the old form
  },
} as const;

const ackBodySchema = {
  type: "object",
  required: ["contactVersion"],
  properties: { contactVersion: { type: "integer" } },
} as const;

export interface AppDeps {
  config: Config;
  store: BookingStore;
  now?: () => number;
  generateCode?: () => string;
  logger?: boolean;
  onContactChange?: (delivery: Delivery) => void; // the worker cuts the open request to the old contact
}

// Does not listen, so tests can call it with app.inject().
export async function buildApp(deps: AppDeps) {
  const { config, store, now = Date.now, generateCode: newCode = generateCode } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    // HEAD /:code would get its own rate limit, a second budget for guessing codes.
    exposeHeadRoutes: false,
    // By default Fastify turns 777 into "777" and drops unknown fields. Both must be a 400.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  // global: false, so only routes that ask for a limit get one.
  await app.register(rateLimit, { global: false });

  app.post<{ Body: { reservationId: string; guest: string | Contact } }>(
    "/bookings",
    { schema: { body: bookingBodySchema } },
    async (request, reply) => {
      const { reservationId } = request.body;
      const guest = parseContact(request.body.guest);
      if (!guest) throw httpError(400, CONTACT_RULE);

      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const booking: Booking = { code: newCode(), reservationId, guest, createdAt: now() };
        // Outbox: the booking and its delivery are saved in one write, and only the worker sends.
        const result = await store.createBooking(booking, pendingDelivery(booking));
        if (result.ok) return reply.code(202).send({ reservationId, status: "pending_delivery" });

        if (result.conflict === "reservationId") {
          // Seen before: the same guest gets the current status, another guest is a conflict.
          const { existing } = result;
          if (!sameContact(existing.booking.guest, guest)) {
            throw httpError(409, "This reservationId already exists with a different guest");
          }
          const status = existing.delivery.status === "delivered" ? "delivered" : "pending_delivery";
          return reply.code(200).send({ reservationId, status });
        }
        // The code is taken: try another one.
      }
      throw httpError(500, "Could not generate a free confirmation code");
    },
  );

  // Saves the new contact and sends nothing: the worker finds the delivery due on its next tick.
  app.put<{ Params: { reservationId: string }; Body: Contact }>(
    "/bookings/:reservationId/contact",
    { schema: { body: contactSchema } },
    async (request) => {
      const { reservationId } = request.params;
      const contact = parseContact(request.body);
      if (!contact) throw httpError(400, CONTACT_RULE);
      const delivery = await store.changeContact(reservationId, contact, now());
      if (!delivery) throw httpError(404, "No booking with this reservationId");
      // Before the answer, so no request to the old contact is open after it. in_flight means that the contact was already this one.
      if (delivery.status === "pending") deps.onContactChange?.(delivery);
      return { reservationId, status: delivery.status, contactVersion: delivery.contactVersion };
    },
  );

  // Called by the guest device. No auth: the messageId is a random UUID, so it can't be guessed.
  app.post<{ Params: { messageId: string }; Body: { contactVersion: number } }>(
    "/deliveries/:messageId/ack",
    { schema: { body: ackBodySchema } },
    async (request) => {
      const { messageId } = request.params;
      const { contactVersion } = request.body;
      const result = await store.ackDelivery(messageId, contactVersion, now());
      if (!result) throw deliveryNotFound();
      const { status, ignored } = result;
      request.log.info({ messageId, contactVersion }, ignored ? "ack from an old contact ignored" : "delivery acked");
      return ignored ? { messageId, status, ignored } : { messageId, status };
    },
  );

  // The confirmation code is left out: it only travels to the guest.
  app.get<{ Params: { messageId: string } }>("/deliveries/:messageId", async (request) => {
    const delivery = await store.getDelivery(request.params.messageId);
    if (!delivery) throw deliveryNotFound();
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
      if (!code) throw httpError(400, CODE_RULE);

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

// Times are stored as epoch ms and shown as ISO strings.
function iso(time: number | null) {
  return time === null ? null : new Date(time).toISOString();
}

// Fastify turns an error with a statusCode into a JSON reply with that status.
function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

const deliveryNotFound = () => httpError(404, "No delivery with this messageId");
