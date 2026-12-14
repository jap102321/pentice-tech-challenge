export interface Booking {
  code: string; // lowercase
  reservationId: string;
  guest: string;
  createdAt: number; // epoch ms
}

export type CreateResult =
  | { ok: true }
  | { ok: false; conflict: "code" }
  | { ok: false; conflict: "reservationId"; existing: Booking };

export interface BookingStore {
  // Saves the booking only if both its code and its reservationId are free.
  // The check and the write are one atomic step. On a reservationId conflict
  // it returns the booking that is already there, so the caller needs no second read.
  createBooking(booking: Booking): Promise<CreateResult>;
  getByCode(code: string): Promise<Booking | undefined>;
}
