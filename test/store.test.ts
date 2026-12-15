import { describe, expect, it } from "vitest";
import { backoffMs } from "../src/delivery/backoff";
import type { Booking, Delivery } from "../src/store/BookingStore";
import { createMemoryStore } from "../src/store/MemoryStore";

const booking: Booking = { code: "ab12z", reservationId: "R123", guest: "ana@example.com", createdAt: 1000 };
const delivery: Delivery = {
  messageId: "m1",
  code: "ab12z",
  reservationId: "R123",
  guest: "ana@example.com",
  status: "pending",
  attempts: 0,
  nextAttemptAt: 1000,
  leaseUntil: null,
  lastError: null,
  createdAt: 1000,
  deliveredAt: null,
};

async function setup() {
  const store = createMemoryStore();
  await store.createBooking(booking, delivery);
  const current = async () => (await store.getByCode("ab12z"))!.delivery;
  return { store, current };
}

describe("delivery state in the store", () => {
  it("claims a due delivery only once, with a lease", async () => {
    const { store } = await setup();

    expect(await store.claimDueDeliveries(999, 6000)).toEqual([]); // not due yet
    const claimed = await store.claimDueDeliveries(1000, 6000);
    const again = await store.claimDueDeliveries(1000, 6000);

    expect(claimed).toEqual([{ ...delivery, status: "in_flight", attempts: 1, leaseUntil: 6000 }]);
    expect(again).toEqual([]);
  });

  it("shows an unacked delivery as expired after its lease, and makes it due again after a retry", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);

    expect(await store.listExpiredLeases(5999)).toEqual([]);
    expect(await store.listExpiredLeases(6000)).toHaveLength(1);

    await store.retryLater("m1", 1, 7000, "no ack");

    expect(await current()).toMatchObject({ status: "pending", nextAttemptAt: 7000, leaseUntil: null, lastError: "no ack" });
    expect(await store.claimDueDeliveries(7000, 12_000)).toMatchObject([{ attempts: 2, leaseUntil: 12_000 }]);
  });

  it("ignores a late failure report from an older attempt", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    await store.retryLater("m1", 1, 7000, "timeout");
    await store.claimDueDeliveries(7000, 12_000); // attempt 2 is now in flight

    await store.retryLater("m1", 1, 9000, "late report from attempt 1");

    expect(await current()).toMatchObject({ status: "in_flight", attempts: 2, lastError: "timeout" });
  });

  it("keeps a delivery delivered when the failure report comes after the ack", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);

    expect(await store.ackDelivery("m1", 2000)).toBe(true);
    await store.retryLater("m1", 1, 7000, "timeout");

    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 2000 });
    expect(await store.claimDueDeliveries(99_000, 99_999)).toEqual([]);
  });

  it("accepts a late ack for a delivery that is waiting for a retry", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    await store.retryLater("m1", 1, 7000, "timeout");

    expect(await store.ackDelivery("m1", 6500)).toBe(true);

    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 6500 });
    expect(await store.claimDueDeliveries(7000, 12_000)).toEqual([]);
  });

  it("does not let a caller change stored data through a returned object", async () => {
    const { store, current } = await setup();

    (await current()).status = "delivered";

    expect((await current()).status).toBe("pending");
  });
});

describe("backoff", () => {
  it("stays between 0 and the exponential ceiling, and never goes over the cap", () => {
    for (let attempts = 1; attempts <= 40; attempts++) {
      const ceiling = Math.min(60_000, 1000 * 2 ** (attempts - 1));
      for (let i = 0; i < 50; i++) {
        const delay = backoffMs(attempts, 1000, 60_000);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(ceiling);
      }
    }
  });
});
