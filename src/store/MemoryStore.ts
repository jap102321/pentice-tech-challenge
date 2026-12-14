import type { Booking, BookingStore } from "./BookingStore";
import { createMutex } from "./mutex";

export function createMemoryStore(): BookingStore {
  const byCode = new Map<string, Booking>();
  const byReservationId = new Map<string, Booking>();
  const exclusive = createMutex();

  return {
    createBooking: (booking) =>
      exclusive(async () => {
        const existing = byReservationId.get(booking.reservationId);
        if (existing) return { ok: false, conflict: "reservationId", existing };
        if (byCode.has(booking.code)) return { ok: false, conflict: "code" };
        byCode.set(booking.code, booking);
        byReservationId.set(booking.reservationId, booking);
        return { ok: true };
      }),

    getByCode: async (code) => byCode.get(code),
  };
}
