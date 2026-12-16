import { randomUUID } from "node:crypto";
import type { Contact } from "../domain/contact";

export interface Booking {
  code: string; // lowercase
  reservationId: string;
  guest: Contact;
  createdAt: number; // epoch ms
}

// The message for one booking, saved in the same write (outbox). It holds all the worker needs to send it.
export interface Delivery {
  messageId: string; // each address drops repeats by it, so it never changes, not even with a new contact
  code: string;
  reservationId: string;
  contact: Contact; // where to send
  contactVersion: number; // starts at 1. An ack counts only with the current one
  // pending: waits for nextAttemptAt. in_flight: sent, waits for the ack until leaseUntil.
  status: "pending" | "in_flight" | "delivered";
  attempts: number;
  attemptsAtContactChange: number; // the backoff counts from here, so a new contact starts with short delays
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
    contact: booking.guest,
    contactVersion: 1,
    status: "pending",
    attempts: 0,
    attemptsAtContactChange: 0,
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

export interface AckResult {
  status: Delivery["status"];
  ignored: boolean;
}

export type CreateResult =
  | { ok: true }
  | { ok: false; conflict: "code" }
  | { ok: false; conflict: "reservationId"; existing: BookingRecord };

// Every write is atomic: it is saved, or it throws and changes nothing. Reads return copies.
export interface BookingStore {
  // Saves both only if the code and the reservationId are free. A taken reservationId returns its record.
  createBooking(booking: Booking, delivery: Delivery): Promise<CreateResult>;
  // Makes the delivery due at once to the new contact. Once delivered, only the booking changes. Undefined if unknown.
  changeContact(reservationId: string, contact: Contact, now: number): Promise<Delivery | undefined>;
  getByCode(code: string): Promise<BookingRecord | undefined>;
  getDelivery(messageId: string): Promise<Delivery | undefined>;

  // Marks the due deliveries as in_flight with this lease, and returns them. Takes the oldest 50, the rest wait for the next call.
  claimDueDeliveries(now: number, leaseUntil: number): Promise<Delivery[]>;
  // Sent, but with no ack before the lease ended.
  listExpiredLeases(now: number): Promise<Delivery[]>;
  // Puts a failed attempt back to pending. Does nothing if it was acked, moved to another contact or sent again since.
  retryLater(messageId: string, attempts: number, nextAttemptAt: number, error: string): Promise<void>;
  // Works from any status. Ignored if it is not for the current contact. Undefined if the messageId is unknown.
  ackDelivery(messageId: string, contactVersion: number, now: number): Promise<AckResult | undefined>;
}
