import type { BookingRecord, BookingStore, Delivery } from "./BookingStore";
import { createMutex } from "./mutex";

export interface MemoryStoreOptions {
  // The file store passes both: the records it loaded, and how to save them.
  records?: BookingRecord[];
  persist?: (records: BookingRecord[]) => Promise<void>;
}

type Undo = () => void;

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

  // Runs one change under the lock and saves it before the caller gets the
  // result, so an answer is never ahead of what is saved. The change adds to
  // `undos` how to take back each thing it did. No undos means that nothing
  // changed, so there is nothing to save. If the save fails, the undos run and
  // the call fails: memory is again what the file holds.
  // Reads don't take the lock: they can see a change a moment before it is
  // saved, or before it is undone.
  const write = <T>(change: (undos: Undo[]) => T) =>
    exclusive(async () => {
      const undos: Undo[] = [];
      const result = change(undos);
      if (undos.length === 0) return result;
      try {
        await persist?.([...byCode.values()]);
      } catch (error) {
        for (const undo of undos) undo();
        throw error;
      }
      return result;
    });

  // Every change to a stored delivery goes through here, so it can be undone.
  function update(undos: Undo[], delivery: Delivery, changes: Partial<Delivery>) {
    const before = { ...delivery };
    undos.push(() => Object.assign(delivery, before));
    Object.assign(delivery, changes);
  }

  // ponytail: this walks every delivery, delivered ones too, on each worker tick.
  // Keep a separate list of open deliveries if the volume grows.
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

    getByCode: async (code) => structuredClone(byCode.get(code)),
    getDelivery: async (messageId) => structuredClone(deliveries.get(messageId)),

    claimDueDeliveries: (now, leaseUntil) =>
      write((undos) => {
        const due = select((d) => d.status === "pending" && d.nextAttemptAt <= now);
        for (const d of due) update(undos, d, { status: "in_flight", leaseUntil, attempts: d.attempts + 1 });
        return structuredClone(due);
      }),

    listExpiredLeases: async (now) =>
      structuredClone(select((d) => d.status === "in_flight" && d.leaseUntil !== null && d.leaseUntil <= now)),

    retryLater: (messageId, attempts, nextAttemptAt, error) =>
      write((undos) => {
        const delivery = deliveries.get(messageId);
        // A failure report can arrive late. If the ack already landed, or a newer
        // attempt is in flight, the report is stale and must not undo them.
        if (!delivery || delivery.status !== "in_flight" || delivery.attempts !== attempts) return;
        update(undos, delivery, { status: "pending", nextAttemptAt, leaseUntil: null, lastError: error });
      }),

    ackDelivery: (messageId, now) =>
      write((undos) => {
        const delivery = deliveries.get(messageId);
        if (!delivery) return false;
        // Idempotent. A late ack still counts, whatever the status is by now.
        if (delivery.status !== "delivered") {
          update(undos, delivery, { status: "delivered", deliveredAt: now, leaseUntil: null });
        }
        return true;
      }),
  };
}
