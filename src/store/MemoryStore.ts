import { sameContact } from "../domain/contact";
import type { Booking, BookingRecord, BookingStore, Delivery } from "./BookingStore";
import { createMutex } from "./mutex";

export interface MemoryStoreOptions {
  // The file store passes both: what it loaded, and how to save.
  records?: BookingRecord[];
  persist?: (records: BookingRecord[]) => Promise<void>;
}

type Undo = () => void;

// Each send ends in a save of its own. With no cap, a big backlog waits longer for the disk than its lease lasts.
const MAX_CLAIM = 50;

export function createMemoryStore({ records = [], persist }: MemoryStoreOptions = {}): BookingStore {
  const byCode = new Map<string, BookingRecord>();
  const byReservationId = new Map<string, BookingRecord>();
  const deliveries = new Map<string, Delivery>(); // by messageId
  const exclusive = createMutex();

  function add(record: BookingRecord) {
    byCode.set(record.booking.code, record);
    byReservationId.set(record.booking.reservationId, record);
    deliveries.set(record.delivery.messageId, record.delivery);
  }
  records.forEach(add);

  // Runs one change under the lock and saves it. If the save fails, the change is undone and the call fails.
  const write = <T>(change: (undos: Undo[]) => T) =>
    exclusive(async () => {
      const undos: Undo[] = [];
      const result = change(undos);
      if (undos.length === 0) return result; // nothing changed, nothing to save
      try {
        await persist?.([...byCode.values()]);
      } catch (error) {
        for (const undo of undos) undo();
        throw error;
      }
      return result;
    });

  // The only way to change what is stored, so every change can be undone.
  function update<T extends Booking | Delivery>(undos: Undo[], stored: T, changes: Partial<T>) {
    const before = { ...stored };
    undos.push(() => Object.assign(stored, before));
    Object.assign(stored, changes);
  }

  // Limit: walks every delivery on each tick, delivered ones too. Keep a list of open ones if the volume grows.
  const select = (wanted: (delivery: Delivery) => boolean) => [...deliveries.values()].filter(wanted);

  return {
    createBooking: (booking, delivery) =>
      write((undos) => {
        const existing = byReservationId.get(booking.reservationId);
        if (existing) return { ok: false, conflict: "reservationId", existing: structuredClone(existing) };
        if (byCode.has(booking.code)) return { ok: false, conflict: "code" };

        add(structuredClone({ booking, delivery }));
        undos.push(() => {
          byCode.delete(booking.code);
          byReservationId.delete(booking.reservationId);
          deliveries.delete(delivery.messageId);
        });
        return { ok: true };
      }),

    changeContact: (reservationId, contact, now) =>
      write((undos) => {
        const record = byReservationId.get(reservationId);
        if (!record) return undefined;
        const { booking, delivery } = record;
        if (!sameContact(booking.guest, contact)) {
          update(undos, booking, { guest: contact });
          // Once delivered, the guest has the code: nothing to send again.
          if (delivery.status !== "delivered") {
            update(undos, delivery, {
              contact,
              contactVersion: delivery.contactVersion + 1,
              status: "pending",
              nextAttemptAt: now,
              leaseUntil: null,
              // attempts is not reset: retryLater needs it to drop a late report from the old contact.
              attemptsAtContactChange: delivery.attempts,
              lastError: "contact changed",
            });
          }
        }
        return structuredClone(delivery);
      }),

    // Reads take no lock, so they can see a change just before it is saved or undone.
    getByCode: async (code) => structuredClone(byCode.get(code)),
    getDelivery: async (messageId) => structuredClone(deliveries.get(messageId)),

    claimDueDeliveries: (now, leaseUntil) =>
      write((undos) => {
        // Oldest first, so guests that never answer can't hold back the rest.
        const due = select((d) => d.status === "pending" && d.nextAttemptAt <= now)
          .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
          .slice(0, MAX_CLAIM);
        for (const d of due) update(undos, d, { status: "in_flight", leaseUntil, attempts: d.attempts + 1 });
        return structuredClone(due);
      }),

    listExpiredLeases: async (now) =>
      structuredClone(select((d) => d.status === "in_flight" && d.leaseUntil !== null && d.leaseUntil <= now)),

    retryLater: (messageId, attempts, nextAttemptAt, error) =>
      write((undos) => {
        const delivery = deliveries.get(messageId);
        // A late report must not undo an ack, a contact change or a newer attempt.
        if (!delivery || delivery.status !== "in_flight" || delivery.attempts !== attempts) return;
        update(undos, delivery, { status: "pending", nextAttemptAt, leaseUntil: null, lastError: error });
      }),

    ackDelivery: (messageId, contactVersion, now) =>
      write((undos) => {
        const delivery = deliveries.get(messageId);
        if (!delivery) return undefined;
        // The old contact may belong to someone else, so its ack must not stop the delivery to the new one.
        if (contactVersion !== delivery.contactVersion) return { status: delivery.status, ignored: true };
        // A late ack still counts, and a repeated one changes nothing.
        if (delivery.status !== "delivered") {
          update(undos, delivery, { status: "delivered", deliveredAt: now, leaseUntil: null });
        }
        return { status: delivery.status, ignored: false };
      }),
  };
}
