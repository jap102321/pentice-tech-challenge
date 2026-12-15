import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { backoffMs } from "../src/delivery/backoff";
import type { Booking, BookingRecord, Delivery } from "../src/store/BookingStore";
import { createFileStore } from "../src/store/FileStore";
import { createMemoryStore } from "../src/store/MemoryStore";
import { tempStoreFile } from "./tempStoreFile";

const booking: Booking = { code: "ab12z", reservationId: "R123", guest: "ana@example.com", createdAt: 1000 };
const delivery: Delivery = {
  messageId: "m1",
  code: "ab12z",
  reservationId: "R123",
  status: "pending",
  attempts: 0,
  nextAttemptAt: 1000,
  leaseUntil: null,
  lastError: null,
  createdAt: 1000,
  deliveredAt: null,
};

const stores = [
  ["memory", async () => createMemoryStore()],
  ["file", async () => createFileStore(await tempStoreFile())],
] as const;

// Both stores must behave the same.
describe.each(stores)("delivery state in the %s store", (_name, createStore) => {
  async function setup() {
    const store = await createStore();
    await store.createBooking(booking, delivery);
    const current = async () => (await store.getByCode("ab12z"))!.delivery;
    return { store, current };
  }

  it("claims a due delivery only once, with a lease", async () => {
    const { store } = await setup();

    expect(await store.claimDueDeliveries(999, 6000)).toEqual([]); // not due yet
    const claimed = await store.claimDueDeliveries(1000, 6000);
    const again = await store.claimDueDeliveries(1000, 6000);

    expect(claimed).toEqual([{ ...delivery, status: "in_flight", attempts: 1, leaseUntil: 6000 }]);
    expect(again).toEqual([]);
  });

  it("claims at most 50 at a time, the ones that waited longest first", async () => {
    const store = await createStore();
    // Saved newest first: R0 is due last.
    for (let i = 0; i < 60; i++) {
      const ids = { code: String(i).padStart(5, "0"), reservationId: `R${i}` };
      await store.createBooking({ ...booking, ...ids }, { ...delivery, ...ids, messageId: `m${i}`, nextAttemptAt: 1000 - i });
    }

    const first = await store.claimDueDeliveries(1000, 6000);
    const second = await store.claimDueDeliveries(1000, 6000);

    expect(first.map((d) => d.messageId)).toEqual(Array.from({ length: 50 }, (_, i) => `m${59 - i}`));
    expect(second.map((d) => d.messageId)).toEqual(Array.from({ length: 10 }, (_, i) => `m${9 - i}`));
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

describe("file store", () => {
  it("gives a new store on the same file the same bookings and deliveries", async () => {
    const file = await tempStoreFile();
    const first = await createFileStore(file);
    await first.createBooking(booking, delivery);
    await first.claimDueDeliveries(1000, 6000);

    const second = await createFileStore(file);

    const inFlight = { ...delivery, status: "in_flight", attempts: 1, leaseUntil: 6000 };
    expect(await second.getByCode("ab12z")).toEqual({ booking, delivery: inFlight });
    // The lease was saved too: the message may still be on its way, so it is not sent again yet.
    expect(await second.claimDueDeliveries(1000, 6000)).toEqual([]);
    expect(await second.listExpiredLeases(6000)).toEqual([inFlight]);
    expect(await second.createBooking(booking, delivery)).toMatchObject({ ok: false, conflict: "reservationId" });
  });

  it("refuses to start on a file that is not valid JSON", async () => {
    const file = await tempStoreFile();
    await writeFile(file, "{ not json");

    await expect(createFileStore(file)).rejects.toThrow("not valid JSON");
  });

  const record = { booking, delivery };
  const other = {
    booking: { ...booking, code: "zz999", reservationId: "R456" },
    delivery: { ...delivery, messageId: "m2", code: "zz999", reservationId: "R456" },
  };
  it.each([
    ["is not an array", {}, "must hold an array"],
    ["holds an empty record", [null], "record 0 has no booking.code"],
    ["has a booking without a code", [{ ...record, booking: { ...booking, code: 7 } }], "record 0 has no booking.code"],
    [
      "has a booking without a reservationId",
      [record, { ...other, booking: { ...other.booking, reservationId: undefined } }],
      "record 1 has no booking.reservationId",
    ],
    ["has a booking without a delivery", [{ booking }], "record 0 has no delivery.messageId"],
    ["repeats a code", [record, { ...other, booking: { ...other.booking, code: "ab12z" } }], "same booking.code"],
    [
      "repeats a reservationId",
      [record, { ...other, booking: { ...other.booking, reservationId: "R123" } }],
      "same booking.reservationId",
    ],
    ["repeats a messageId", [record, { ...other, delivery }], "same delivery.messageId"],
  ])("refuses to start on a file that %s", async (_name, content, message) => {
    const file = await tempStoreFile();
    await writeFile(file, JSON.stringify(content));

    await expect(createFileStore(file)).rejects.toThrow(message);
  });
});

describe("saving changes", () => {
  it("does not save when nothing changed", async () => {
    const saved: BookingRecord[][] = [];
    const store = createMemoryStore({ persist: async (records) => void saved.push(records) });

    await store.claimDueDeliveries(1000, 6000); // nothing is due
    await store.ackDelivery("unknown", 1000);
    expect(saved).toHaveLength(0);

    await store.createBooking(booking, delivery);
    expect(saved).toHaveLength(1);
  });

  // A store with one booking, on a disk that can be full.
  async function setup() {
    const disk = { isFull: false };
    const store = createMemoryStore({
      persist: async () => {
        if (disk.isFull) throw new Error("disk full");
      },
    });
    await store.createBooking(booking, delivery);
    const current = () => store.getDelivery("m1");
    // Runs one write that can't be saved. The disk works again after it.
    const failToSave = async (write: () => Promise<unknown>) => {
      disk.isFull = true;
      await expect(write()).rejects.toThrow("disk full");
      disk.isFull = false;
    };
    return { store, current, failToSave };
  }

  it("takes back a new booking when the save fails, so a retry creates it", async () => {
    const { store, failToSave } = await setup();
    const second: Booking = { ...booking, code: "zz999", reservationId: "R456" };
    const secondDelivery: Delivery = { ...delivery, messageId: "m2", code: "zz999", reservationId: "R456" };

    await failToSave(() => store.createBooking(second, secondDelivery));

    expect(await store.getByCode("zz999")).toBeUndefined();
    expect(await store.getDelivery("m2")).toBeUndefined();
    expect(await store.createBooking(second, secondDelivery)).toEqual({ ok: true });
    expect(await store.getByCode("ab12z")).toEqual({ booking, delivery }); // the first one is untouched
  });

  it("takes back a claim when the save fails, so the next call claims it as the same attempt", async () => {
    const { store, current, failToSave } = await setup();

    await failToSave(() => store.claimDueDeliveries(1000, 6000));

    expect(await current()).toEqual(delivery); // still pending, with 0 attempts
    expect(await store.claimDueDeliveries(1000, 6000)).toMatchObject([{ messageId: "m1", attempts: 1 }]);
  });

  it("takes back an ack when the save fails", async () => {
    const { store, current, failToSave } = await setup();
    const [claimed] = await store.claimDueDeliveries(1000, 6000);

    await failToSave(() => store.ackDelivery("m1", 2000));

    expect(await current()).toEqual(claimed); // in flight, not delivered
    expect(await store.ackDelivery("m1", 3000)).toBe(true);
    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 3000 });
  });

  it("takes back a failed attempt's report when the save fails", async () => {
    const { store, current, failToSave } = await setup();
    const [claimed] = await store.claimDueDeliveries(1000, 6000);

    await failToSave(() => store.retryLater("m1", 1, 7000, "timeout"));

    expect(await current()).toEqual(claimed); // in flight, so the worker finds it when its lease ends
    expect(await store.listExpiredLeases(6000)).toEqual([claimed]);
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
