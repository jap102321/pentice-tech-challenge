import type { BookingRecord, BookingStore, Delivery } from "./BookingStore";
import { createMutex } from "./mutex";

export function createMemoryStore(): BookingStore {
  const byCode = new Map<string, BookingRecord>();
  const byReservationId = new Map<string, BookingRecord>();
  const deliveries = new Map<string, Delivery>(); // by messageId
  const exclusive = createMutex();

  // ponytail: this walks every delivery, delivered ones too, on each worker tick.
  // Keep a separate list of open deliveries if the volume grows.
  const select = (wanted: (delivery: Delivery) => boolean) => [...deliveries.values()].filter(wanted);

  return {
    createBooking: (booking, delivery) =>
      exclusive(async () => {
        const existing = byReservationId.get(booking.reservationId);
        if (existing) return { ok: false, conflict: "reservationId", existing: structuredClone(existing) };
        if (byCode.has(booking.code)) return { ok: false, conflict: "code" };

        const record = structuredClone({ booking, delivery });
        byCode.set(booking.code, record);
        byReservationId.set(booking.reservationId, record);
        deliveries.set(delivery.messageId, record.delivery);
        return { ok: true };
      }),

    getByCode: async (code) => structuredClone(byCode.get(code)),

    claimDueDeliveries: (now, leaseUntil) =>
      exclusive(async () => {
        const due = select((d) => d.status === "pending" && d.nextAttemptAt <= now);
        for (const delivery of due) {
          delivery.status = "in_flight";
          delivery.leaseUntil = leaseUntil;
          delivery.attempts += 1;
        }
        return structuredClone(due);
      }),

    listExpiredLeases: async (now) =>
      structuredClone(select((d) => d.status === "in_flight" && d.leaseUntil !== null && d.leaseUntil <= now)),

    retryLater: (messageId, attempts, nextAttemptAt, error) =>
      exclusive(async () => {
        const delivery = deliveries.get(messageId);
        // A failure report can arrive late. If the ack already landed, or a newer
        // attempt is in flight, the report is stale and must not undo them.
        if (!delivery || delivery.status !== "in_flight" || delivery.attempts !== attempts) return;
        delivery.status = "pending";
        delivery.nextAttemptAt = nextAttemptAt;
        delivery.leaseUntil = null;
        delivery.lastError = error;
      }),

    ackDelivery: (messageId, now) =>
      exclusive(async () => {
        const delivery = deliveries.get(messageId);
        if (!delivery) return false;
        // Idempotent. A late ack still counts, whatever the status is by now.
        if (delivery.status !== "delivered") {
          delivery.status = "delivered";
          delivery.deliveredAt = now;
          delivery.leaseUntil = null;
        }
        return true;
      }),
  };
}
