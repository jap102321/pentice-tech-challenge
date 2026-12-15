import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { type Config, loadConfig } from "../src/config";
import { generateCode } from "../src/domain/code";
import type { BookingStore } from "../src/store/BookingStore";
import { createFileStore } from "../src/store/FileStore";
import { createMemoryStore } from "../src/store/MemoryStore";
import { tempStoreFile } from "./tempStoreFile";

const ana = { reservationId: "R123", guest: "ana@example.com" };
const bob = { reservationId: "R456", guest: "bob@example.com" };

// `codes` records every generated code, because a POST response never contains it.
async function setup(options: { config?: Partial<Config>; nextCode?: () => string; store?: BookingStore } = {}) {
  const codes: string[] = [];
  const nextCode = options.nextCode ?? generateCode;
  const store = options.store ?? createMemoryStore();
  const app = await buildApp({
    config: { ...loadConfig({}), ...options.config },
    store,
    now: () => Date.parse("2026-01-01T10:00:00.000Z"),
    generateCode: () => {
      const code = nextCode();
      codes.push(code);
      return code;
    },
  });
  const post = (payload: object) => app.inject({ method: "POST", url: "/bookings", payload });
  const get = (code: string) => app.inject({ method: "GET", url: `/${code}` });
  // The bookings that were really saved, found through the generated codes.
  const saved = async () => {
    const records = await Promise.all([...new Set(codes)].map((code) => store.getByCode(code)));
    return records.flatMap((record) => (record ? [record.booking] : []));
  };
  return { app, codes, post, get, saved };
}

describe("POST /bookings", () => {
  it("gives 500 parallel bookings 500 unique codes", async () => {
    const { post, codes, saved } = await setup();

    const responses = await Promise.all(
      Array.from({ length: 500 }, (_, i) => post({ reservationId: `R${i}`, guest: `guest${i}@example.com` })),
    );

    expect(responses.every((r) => r.statusCode === 202)).toBe(true);
    expect(codes.every((code) => /^[a-z0-9]{5}$/.test(code))).toBe(true);
    // Each saved code belongs to a different reservation.
    expect(new Set((await saved()).map((b) => b.reservationId)).size).toBe(500);
  });

  // 100, not 500: about half of the waiting requests fail each round, so 500 could run out of their 10 tries.
  it("gives every parallel booking its own code when the generator repeats itself", async () => {
    let calls = 0;
    const { post, codes, saved } = await setup({
      // Every code comes out twice: 00000, 00000, 00001, 00001...
      nextCode: () => String(Math.floor(calls++ / 2)).padStart(5, "0"),
    });

    const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => post({ ...ana, reservationId: `R${i}` })));

    expect(responses.every((r) => r.statusCode === 202)).toBe(true);
    expect(new Set((await saved()).map((b) => b.reservationId)).size).toBe(100);
    expect(codes.length).toBeGreaterThanOrEqual(150); // half of the first codes were taken
  });

  // With the file store a write really waits in the middle, so this is where the mutex matters.
  it("keeps every booking in the file when 300 of them arrive at once, each one twice", async () => {
    const file = await tempStoreFile();
    const { post } = await setup({ store: await createFileStore(file) });

    const responses = await Promise.all(
      Array.from({ length: 600 }, (_, i) => post({ ...ana, reservationId: `R${i % 300}` })),
    );

    expect(responses.filter((r) => r.statusCode === 202)).toHaveLength(300);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(300);
    // Every delivery is still pending, so claiming batch after batch on the reopened store returns them all.
    const reopened = await createFileStore(file);
    const claim = () => reopened.claimDueDeliveries(Date.now(), Date.now());
    const deliveries = await claim();
    for (let batch = await claim(); batch.length > 0; batch = await claim()) deliveries.push(...batch);
    expect(deliveries).toHaveLength(300);
    expect(new Set(deliveries.map((d) => d.reservationId)).size).toBe(300);
    expect(new Set(deliveries.map((d) => d.code)).size).toBe(300);
  });

  it("is idempotent by reservationId and never returns the code", async () => {
    const { post, saved } = await setup();

    const first = await post(ana);
    const second = await post(ana);

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect(first.json()).toEqual({ reservationId: "R123", status: "pending_delivery" });
    expect(second.json()).toEqual(first.json());
    expect(await saved()).toHaveLength(1);
  });

  it("creates one booking when the same request arrives 50 times at once", async () => {
    const { post, saved } = await setup();

    const responses = await Promise.all(Array.from({ length: 50 }, () => post(ana)));

    expect(responses.filter((r) => r.statusCode === 202)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(49);
    expect(await saved()).toHaveLength(1);
  });

  it("returns 409 for the same reservationId with a different guest", async () => {
    const { post, saved } = await setup();
    await post(ana);

    const response = await post({ ...ana, guest: "bob@example.com" });

    expect(response.statusCode).toBe(409);
    expect((await saved()).map((b) => b.guest)).toEqual(["ana@example.com"]);
  });

  it("generates another code when the first one is taken", async () => {
    const sequence = ["aaaaa", "aaaaa", "bbbbb"];
    const { post, saved } = await setup({ nextCode: () => sequence.shift()! });
    await post(ana);

    const response = await post(bob);

    expect(response.statusCode).toBe(202);
    expect((await saved()).map((b) => [b.code, b.reservationId])).toEqual([
      ["aaaaa", "R123"],
      ["bbbbb", "R456"],
    ]);
  });

  it("returns 500 after 10 codes in a row are taken", async () => {
    const { post, codes } = await setup({ nextCode: () => "aaaaa" });
    await post(ana);

    const response = await post(bob);

    expect(response.statusCode).toBe(500);
    expect(codes).toHaveLength(1 + 10);
  });

  it("returns 400 for a body without a guest", async () => {
    const { post } = await setup();

    expect((await post({ reservationId: "R123" })).statusCode).toBe(400);
  });

  it("returns 400 for a field with the wrong type, and saves nothing", async () => {
    const { post, saved } = await setup();

    expect((await post({ reservationId: 777, guest: "ana@example.com" })).statusCode).toBe(400);
    expect((await post({ reservationId: "R123", guest: true })).statusCode).toBe(400);
    expect(await saved()).toEqual([]);
  });

  it("returns 400 for a field it does not know, and saves nothing", async () => {
    const { post, saved } = await setup();

    expect((await post({ ...ana, room: "101" })).statusCode).toBe(400);
    expect(await saved()).toEqual([]);
  });

  it("returns 400 for a reservationId that is blank or has white space around it", async () => {
    const { post, saved } = await setup();

    for (const reservationId of ["", " ", " R123", "R123 ", "\tR123", "R123\n"]) {
      expect((await post({ ...ana, reservationId })).statusCode).toBe(400);
    }
    expect(await saved()).toEqual([]);
  });

  it("compares the reservationId exactly, so another case is another reservation", async () => {
    const { post, saved } = await setup();

    for (const reservationId of ["R123", "r123", "R 123", "7"]) {
      expect((await post({ ...ana, reservationId })).statusCode).toBe(202);
    }
    expect(await saved()).toHaveLength(4);
  });
});

describe("GET /:code", () => {
  // No worker runs in this file, so the delivery saved with the booking stays pending.
  it("returns the booking and its delivery, ignoring the case of the code", async () => {
    const { post, get } = await setup({ nextCode: () => "ab12z" });
    await post(ana);

    const response = await get("AB12Z");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      code: "ab12z",
      reservationId: "R123",
      guest: "ana@example.com",
      createdAt: "2026-01-01T10:00:00.000Z",
      delivery: { status: "pending", attempts: 0, deliveredAt: null },
    });
  });

  it("returns 400 for a code with the wrong shape", async () => {
    const { get } = await setup();

    for (const code of ["abc", "abcdef", "ab-12"]) {
      const response = await get(code);
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe("A code is 5 characters from abcdefghijklmnopqrstuvwxyz0123456789");
    }
  });

  it("returns 404 for a code that does not exist", async () => {
    const { get } = await setup();

    expect((await get("zzzzz")).statusCode).toBe(404);
  });

  it("masks the guest contact when the config asks for it", async () => {
    const { post, get } = await setup({ nextCode: () => "ab12z", config: { maskGuestContact: true } });
    await post(ana);

    expect((await get("ab12z")).json().guest).toBe("a***@example.com");
  });

  it("returns 429 after the limit, and only on this route", async () => {
    const { post, get } = await setup({ config: { rateLimitMax: 3 } });

    for (let i = 0; i < 3; i++) expect((await get("zzzzz")).statusCode).toBe(404);

    expect((await get("zzzzz")).statusCode).toBe(429);
    expect((await post(ana)).statusCode).toBe(202);
  });

  // HEAD would get its own rate limit, a second budget for guessing codes.
  it("has no HEAD route that could be used to guess codes", async () => {
    const { app, post } = await setup({ nextCode: () => "ab12z" });
    await post(ana);

    expect((await app.inject({ method: "HEAD", url: "/ab12z" })).statusCode).toBe(404);
  });
});
