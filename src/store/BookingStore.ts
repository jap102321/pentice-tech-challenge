import { randomUUID } from "node:crypto";

export interface Booking {
  code: string; // lowercase
  reservationId: string;
  guest: string;
  createdAt: number; // epoch ms
}

// One confirmation message on its way to the guest. It is saved in the same
// write as its booking (outbox), so a booking can't exist without it. It keeps
// its own code and reservationId, so the worker can send it with no second read.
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

// The first state of the delivery of a new booking.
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

// Every write is one atomic step. Reads return copies, never the stored objects.
export interface BookingStore {
  // Saves the booking and its delivery only if both the code and the
  // reservationId are free. On a reservationId conflict it returns the record
  // that is already there, so the caller needs no second read.
  createBooking(booking: Booking, delivery: Delivery): Promise<CreateResult>;
  getByCode(code: string): Promise<BookingRecord | undefined>;
  getDelivery(messageId: string): Promise<Delivery | undefined>;

  // Marks every pending delivery that is due as in_flight with this lease, and returns them.
  claimDueDeliveries(now: number, leaseUntil: number): Promise<Delivery[]>;
  // Deliveries that were sent but got no ack before their lease ended.
  listExpiredLeases(now: number): Promise<Delivery[]>;
  // Puts a failed attempt back to pending. `attempts` names the attempt that
  // failed: the call does nothing if the delivery was acked or sent again since.
  retryLater(messageId: string, attempts: number, nextAttemptAt: number, error: string): Promise<void>;
  // Marks the delivery as delivered, from any status. False if the messageId is unknown.
  ackDelivery(messageId: string, now: number): Promise<boolean>;
}
