import { randomUUID } from "node:crypto";

export interface Booking {
  code: string; // lowercase
  reservationId: string;
  guest: string;
  createdAt: number; // epoch ms
}

// The message for one booking, saved in the same write (outbox). It holds all the worker needs to send it.
export interface Delivery {
  messageId: string;
  code: string;
  reservationId: string;
  // pending: waits for nextAttemptAt. in_flight: sent, waits for the ack until leaseUntil.
  status: "pending" | "in_flight" | "delivered";
  attempts: number;
  nextAttemptAt: number;
  leaseUntil: number | null;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

export function pendingDelivery(booking: Booking): Delivery {
  return {
    messageId: randomUUID(),
    code: booking.code,
    reservationId: booking.reservationId,
    status: "pending",
    attempts: 0,
    nextAttemptAt: booking.createdAt, // due at once
    leaseUntil: null,
    lastError: null,
    createdAt: booking.createdAt,
    deliveredAt: null,
  };
}

export interface BookingRecord {
  booking: Booking;
  delivery: Delivery;
}

export type CreateResult =
  | { ok: true }
  | { ok: false; conflict: "code" }
  | { ok: false; conflict: "reservationId"; existing: BookingRecord };

// Every write is atomic: it is saved, or it throws and changes nothing. Reads return copies.
export interface BookingStore {
  // Saves both only if the code and the reservationId are free. A taken reservationId returns its record.
  createBooking(booking: Booking, delivery: Delivery): Promise<CreateResult>;
  getByCode(code: string): Promise<BookingRecord | undefined>;
  getDelivery(messageId: string): Promise<Delivery | undefined>;

  // Marks the due deliveries as in_flight with this lease, and returns them. Takes the oldest 50, the rest wait for the next call.
  claimDueDeliveries(now: number, leaseUntil: number): Promise<Delivery[]>;
  // Sent, but with no ack before the lease ended.
  listExpiredLeases(now: number): Promise<Delivery[]>;
  // Puts a failed attempt back to pending. Does nothing if it was acked or sent again since.
  retryLater(messageId: string, attempts: number, nextAttemptAt: number, error: string): Promise<void>;
  // Works from any status. False if the messageId is unknown.
  ackDelivery(messageId: string, now: number): Promise<boolean>;
}
