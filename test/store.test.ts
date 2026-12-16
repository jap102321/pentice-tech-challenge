import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { backoffMs } from "../src/delivery/backoff";
import { type Contact, maskContact } from "../src/domain/contact";
import type { Booking, BookingRecord, Delivery } from "../src/store/BookingStore";
import { createFileStore } from "../src/store/FileStore";
import { createMemoryStore } from "../src/store/MemoryStore";
import { tempStoreFile } from "./tempStoreFile";

const email: Contact = { channel: "email", address: "ana@example.com" };
const sms: Contact = { channel: "sms", address: "+573001234567" };
const booking: Booking = { code: "ab12z", reservationId: "R123", guest: email, createdAt: 1000 };
const delivery: Delivery = {
  messageId: "m1",
  code: "ab12z",
  reservationId: "R123",
  contact: email,
  contactVersion: 1,
  status: "pending",
  attempts: 0,
  attemptsAtContactChange: 0,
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

    expect(await store.ackDelivery("m1", 1, 2000)).toEqual({ status: "delivered", ignored: false });
    await store.retryLater("m1", 1, 7000, "timeout");

    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 2000 });
    expect(await store.claimDueDeliveries(99_000, 99_999)).toEqual([]);
  });

  it("accepts a late ack for a delivery that is waiting for a retry", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    await store.retryLater("m1", 1, 7000, "timeout");

    expect(await store.ackDelivery("m1", 1, 6500)).toEqual({ status: "delivered", ignored: false });

    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 6500 });
    expect(await store.claimDueDeliveries(7000, 12_000)).toEqual([]);
  });

  it("moves a delivery in flight to the new contact, due at once, with the same messageId", async () => {
    const { store } = await setup();
    await store.claimDueDeliveries(1000, 6000);

    const changed = await store.changeContact("R123", sms, 2000);

    const moved = {
      ...delivery,
      contact: sms,
      contactVersion: 2,
      attempts: 1,
      attemptsAtContactChange: 1,
      nextAttemptAt: 2000,
      lastError: "contact changed",
    };
    expect(changed).toEqual(moved);
    expect(await store.getByCode("ab12z")).toEqual({ booking: { ...booking, guest: sms }, delivery: moved });
    expect(await store.claimDueDeliveries(2000, 7000)).toEqual([
      { ...moved, status: "in_flight", attempts: 2, leaseUntil: 7000 },
    ]);
  });

  it("ignores a late failure report from the attempt before a contact change", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    const changed = await store.changeContact("R123", sms, 2000);

    await store.retryLater("m1", 1, 90_000, "late report from the old contact");
    expect(await current()).toEqual(changed); // still due at once

    const [claimed] = await store.claimDueDeliveries(2000, 7000);
    await store.retryLater("m1", 1, 90_000, "late report from the old contact");
    expect(await current()).toEqual(claimed); // the new attempt is still in flight
  });

  it("ignores an ack from the old contact after a change, and counts the one from the new contact", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    const changed = await store.changeContact("R123", sms, 2000);

    expect(await store.ackDelivery("m1", 1, 3000)).toEqual({ status: "pending", ignored: true });
    expect(await current()).toEqual(changed);

    expect(await store.ackDelivery("m1", 2, 4000)).toEqual({ status: "delivered", ignored: false });
    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 4000 });
  });

  it("changes nothing when the new contact is the one it has", async () => {
    const { store } = await setup();
    const [claimed] = await store.claimDueDeliveries(1000, 6000);

    expect(await store.changeContact("R123", { ...email }, 2000)).toEqual(claimed);

    expect(await store.getByCode("ab12z")).toEqual({ booking, delivery: claimed });
  });

  it("changes only the booking once the delivery is delivered", async () => {
    const { store, current } = await setup();
    await store.claimDueDeliveries(1000, 6000);
    await store.ackDelivery("m1", 1, 2000);
    const delivered = await current();

    expect(await store.changeContact("R123", sms, 3000)).toEqual(delivered);

    expect(await store.getByCode("ab12z")).toEqual({ booking: { ...booking, guest: sms }, delivery: delivered });
    expect(await store.claimDueDeliveries(99_000, 99_999)).toEqual([]);
  });

  it("returns nothing for a contact change on an unknown reservation", async () => {
    const { store } = await setup();

    expect(await store.changeContact("R999", sms, 2000)).toBeUndefined();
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

  it("sends to the new contact after a restart", async () => {
    const file = await tempStoreFile();
    const first = await createFileStore(file);
    await first.createBooking(booking, delivery);
    await first.claimDueDeliveries(1000, 6000);
    const changed = await first.changeContact("R123", sms, 2000);

    const second = await createFileStore(file);

    expect(await second.getByCode("ab12z")).toEqual({ booking: { ...booking, guest: sms }, delivery: changed });
    expect(await second.claimDueDeliveries(2000, 7000)).toMatchObject([{ contact: sms, contactVersion: 2, attempts: 2 }]);
  });

  // "Ana" was a valid guest before contacts were checked.
  it.each([
    ["Ana@Example.com", email],
    ["+573001234567", sms],
    ["Ana", { channel: "sms", address: "Ana" }],
  ])("loads a file from before contacts had a channel, with the guest %j", async (guest, contact) => {
    const { contact: _, contactVersion, attemptsAtContactChange, ...oldDelivery } = delivery;
    const file = await tempStoreFile();
    await writeFile(file, JSON.stringify([{ booking: { ...booking, guest }, delivery: { ...oldDelivery, attempts: 3 } }]));

    const store = await createFileStore(file);

    expect(await store.getByCode("ab12z")).toEqual({
      booking: { ...booking, guest: contact },
      delivery: { ...delivery, contact, attempts: 3 },
    });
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
    ["has a booking without a guest", [{ ...record, booking: { ...booking, guest: null } }], "record 0 has no booking.guest"],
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
    await store.ackDelivery("unknown", 1, 1000);
    await store.changeContact("unknown", sms, 1000);
    expect(saved).toHaveLength(0);

    await store.createBooking(booking, delivery);
    expect(saved).toHaveLength(1);

    await store.changeContact("R123", email, 1000); // the contact it has now
    await store.ackDelivery("m1", 7, 1000); // not the current version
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

    await failToSave(() => store.ackDelivery("m1", 1, 2000));

    expect(await current()).toEqual(claimed); // in flight, not delivered
    expect(await store.ackDelivery("m1", 1, 3000)).toEqual({ status: "delivered", ignored: false });
    expect(await current()).toMatchObject({ status: "delivered", deliveredAt: 3000 });
  });

  it("takes back a failed attempt's report when the save fails", async () => {
    const { store, current, failToSave } = await setup();
    const [claimed] = await store.claimDueDeliveries(1000, 6000);

    await failToSave(() => store.retryLater("m1", 1, 7000, "timeout"));

    expect(await current()).toEqual(claimed); // in flight, so the worker finds it when its lease ends
    expect(await store.listExpiredLeases(6000)).toEqual([claimed]);
  });

  it("takes back a contact change when the save fails, in the booking and in the delivery", async () => {
    const { store, failToSave } = await setup();
    const [claimed] = await store.claimDueDeliveries(1000, 6000);

    await failToSave(() => store.changeContact("R123", sms, 2000));

    expect(await store.getByCode("ab12z")).toEqual({ booking, delivery: claimed }); // still in flight to the old contact
    expect(await store.changeContact("R123", sms, 3000)).toMatchObject({ contact: sms, contactVersion: 2 });
  });
});

describe("masked contacts", () => {
  it("shows only the first character of an old address that would not be valid today", () => {
    expect(maskContact({ channel: "sms", address: "Ana" }).address).toBe("A***");
    expect(maskContact({ channel: "email", address: "ana@home@example.com" }).address).toBe("a***");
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
