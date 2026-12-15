import type { BookingRecord, BookingStore, Delivery } from "./BookingStore";
import { createMutex } from "./mutex";

export interface MemoryStoreOptions {
  // The file store passes both: the records it loaded, and how to save them.
  records?: BookingRecord[];
  persist?: (records: BookingRecord[]) => Promise<void>;
}

export function createMemoryStore({ records = [], persist }: MemoryStoreOptions = {}): BookingStore {
  const byCode = new Map<string, BookingRecord>();
  const byReservationId = new Map<string, BookingRecord>();
  const deliveries = new Map<string, Delivery>(); // by messageId
  const exclusive = createMutex();
  let dirty = false; // memory has a change that is not saved yet

  function add(record: BookingRecord) {
    byCode.set(record.booking.code, record);
    byReservationId.set(record.booking.reservationId, record);
    deliveries.set(record.delivery.messageId, record.delivery);
  }
  records.forEach(add);

  // Runs one change under the lock and saves it before the caller gets the
  // result, so an answer is never ahead of what is saved. If the save fails
  // the call fails, `dirty` stays set, and the next write saves again.
  // Reads don't take the lock: they can see a change a moment before it is saved.
  const write = <T>(change: () => T) =>
    exclusive(async () => {
      const result = change();
      if (dirty) {
        await persist?.([...byCode.values()]);
        dirty = false;
      }
      return result;
    });

  // ponytail: this walks every delivery, delivered ones too, on each worker tick.
  // Keep a separate list of open deliveries if the volume grows.
  const select = (wanted: (delivery: Delivery) => boolean) => [...deliveries.values()].filter(wanted);

  return {
    createBooking: (booking, delivery) =>
      write(() => {
        const existing = byReservationId.get(booking.reservationId);
        if (existing) return { ok: false, conflict: "reservationId", existing: structuredClone(existing) };
        if (byCode.has(booking.code)) return { ok: false, conflict: "code" };

        add(structuredClone({ booking, delivery }));
        dirty = true;
        return { ok: true };
      }),

    getByCode: async (code) => structuredClone(byCode.get(code)),
    getDelivery: async (messageId) => structuredClone(deliveries.get(messageId)),

    claimDueDeliveries: (now, leaseUntil) =>
      write(() => {
        const due = select((d) => d.status === "pending" && d.nextAttemptAt <= now);
        for (const delivery of due) {
          delivery.status = "in_flight";
          delivery.leaseUntil = leaseUntil;
          delivery.attempts += 1;
          dirty = true;
        }
        return structuredClone(due);
      }),

    listExpiredLeases: async (now) =>
      structuredClone(select((d) => d.status === "in_flight" && d.leaseUntil !== null && d.leaseUntil <= now)),

    retryLater: (messageId, attempts, nextAttemptAt, error) =>
      write(() => {
        const delivery = deliveries.get(messageId);
        // A failure report can arrive late. If the ack already landed, or a newer
        // attempt is in flight, the report is stale and must not undo them.
        if (!delivery || delivery.status !== "in_flight" || delivery.attempts !== attempts) return;
        delivery.status = "pending";
        delivery.nextAttemptAt = nextAttemptAt;
        delivery.leaseUntil = null;
        delivery.lastError = error;
        dirty = true;
      }),

    ackDelivery: (messageId, now) =>
      write(() => {
        const delivery = deliveries.get(messageId);
        if (!delivery) return false;
        // Idempotent. A late ack still counts, whatever the status is by now.
        if (delivery.status !== "delivered") {
          delivery.status = "delivered";
          delivery.deliveredAt = now;
          delivery.leaseUntil = null;
          dirty = true;
        }
        return true;
      }),
  };
}
