import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { sign } from "../src/delivery/signature";
import { createWebhookChannel, type SendToGuest } from "../src/delivery/webhookChannel";
import { startDeliveryWorker } from "../src/delivery/worker";
import { buildGuestSim, type Mode } from "../src/guest-sim/server";
import type { BookingStore } from "../src/store/BookingStore";
import { createFileStore } from "../src/store/FileStore";
import { createMemoryStore } from "../src/store/MemoryStore";
import { tempStoreFile } from "./tempStoreFile";

const ana = { reservationId: "R123", guest: "ana@example.com" };
const code = "ab12z"; // every test here makes one booking, with this code
const theMessage = { messageId: expect.any(String), confirmationCode: code, reservationId: "R123" };

// Short timeouts, so a delivery with several retries fits in a fraction of a second.
// The rate limit is lifted because these tests poll GET /:code many times a second.
const config = {
  ...loadConfig({}),
  workerIntervalMs: 10,
  ackTimeoutMs: 200,
  backoffBaseMs: 10,
  backoffCapMs: 40,
  rateLimitMax: 100_000,
};

// Fake clock: Date.now() and the worker's timer only move when a test moves
// them. The HTTP calls between the servers are real, so they are not faked.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

// Checks again and again until it passes. With a fake clock, vi.waitFor also
// moves the clock forward by `interval` before each check, so the worker keeps ticking.
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 20 });

const running: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  vi.useRealTimers();
});

// The real thing on localhost: booking server, worker and guest device, each
// talking over HTTP on a free port.
async function start(options: { mode?: Mode; slowMs?: number; store?: BookingStore } = {}) {
  const store = options.store ?? createMemoryStore();
  const app = await buildApp({ config, store, generateCode: () => code });
  const appUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const { mode, slowMs } = options;
  const guest = buildGuestSim({ serverUrl: appUrl, secret: config.webhookSecret, mode, slowMs });
  const guestUrl = await guest.listen({ port: 0, host: "127.0.0.1" });
  const worker = startDeliveryWorker({
    config,
    store,
    send: createWebhookChannel(`${guestUrl}/webhook`, config.webhookSecret),
  });

  const stop = async () => {
    await worker.stop();
    await guest.close();
    await app.close();
  };
  running.push(stop);

  const inbox = async () => (await guest.inject({ method: "GET", url: "/inbox" })).json();
  return {
    stop,
    inbox,
    book: () => app.inject({ method: "POST", url: "/bookings", payload: ana }),
    delivery: async () => (await app.inject({ method: "GET", url: `/${code}` })).json().delivery,
    // The full status, found with the messageId the guest received.
    status: async () => (await app.inject({ method: "GET", url: `/deliveries/${(await inbox())[0].messageId}` })).json(),
    setMode: (next: Mode) => guest.inject({ method: "POST", url: "/admin/mode", payload: { mode: next } }),
  };
}

describe("delivery to the guest", () => {
  it("delivers the confirmation once and ends as delivered", async () => {
    const { book, delivery, inbox } = await start();

    expect((await book()).statusCode).toBe(202);

    // The code reaches the guest out-of-band, through the device.
    await eventually(async () => expect(await inbox()).toEqual([theMessage]));
    await eventually(async () => expect((await delivery()).status).toBe("delivered"));

    // Two full leases later, nothing was sent again.
    await vi.advanceTimersByTimeAsync(config.ackTimeoutMs * 2);
    expect(await inbox()).toEqual([theMessage]);
    expect(await delivery()).toEqual({ status: "delivered", attempts: 1, deliveredAt: expect.any(String) });
    expect((await book()).json()).toEqual({ reservationId: "R123", status: "delivered" });
  });

  it("keeps retrying while the guest is offline, and delivers when it comes back", async () => {
    const { book, delivery, inbox, setMode } = await start({ mode: "offline" });
    await book();

    await eventually(async () => expect((await delivery()).attempts).toBeGreaterThanOrEqual(3));
    expect((await delivery()).status).not.toBe("delivered");
    expect(await inbox()).toEqual([]);

    await setMode("online");

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(await inbox()).toEqual([theMessage]);
  });

  it("sends again when the ack is lost, and the guest still sees the message once", async () => {
    const { book, delivery, inbox } = await start({ mode: "lose_first_ack" });
    await book();

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));

    // The first send reached the guest but its ack was lost, so the server had to send again.
    expect((await delivery()).attempts).toBeGreaterThanOrEqual(2);
    expect(await inbox()).toEqual([theMessage]);
  });

  it("keeps sending while the guest never acks, and the guest still sees the message once", async () => {
    const { book, delivery, inbox, setMode } = await start({ mode: "no_ack" });
    await book();

    await eventually(async () => expect((await delivery()).attempts).toBeGreaterThanOrEqual(3));
    expect((await delivery()).status).not.toBe("delivered");
    expect(await inbox()).toEqual([theMessage]);

    // The device starts to ack: the next repeat is acked, and still not shown again.
    await setMode("online");

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(await inbox()).toEqual([theMessage]);
  });

  it("counts the late ack of a slow guest, after the request to it timed out", async () => {
    // The device answers after 400 ms. The server gives up on a request after 200 ms.
    const { book, delivery, inbox, status } = await start({ mode: "slow", slowMs: config.ackTimeoutMs * 2 });
    await book();

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));

    // The server gave up on the first attempt and sent again. But the message
    // had arrived, and its ack counted when it finally came.
    expect(await status()).toMatchObject({ lastError: expect.any(String) });
    expect((await delivery()).attempts).toBeGreaterThanOrEqual(2);
    expect(await inbox()).toEqual([theMessage]);
  });

  it("resumes a pending delivery when a new instance starts on the same file", async () => {
    const file = await tempStoreFile();

    // First instance: the guest is offline, so the confirmation can't get through.
    const first = await start({ mode: "offline", store: await createFileStore(file) });
    await first.book();
    await eventually(async () => expect((await first.delivery()).attempts).toBeGreaterThanOrEqual(1));
    // Nothing is flushed on shutdown: every change is already in the file when
    // its request is answered. So for the data, stopping here is like a crash.
    await first.stop();

    // Second instance: all it has is the file.
    const second = await start({ mode: "online", store: await createFileStore(file) });

    await eventually(async () => expect((await second.delivery()).status).toBe("delivered"));
    expect(await second.inbox()).toEqual([theMessage]);
    expect((await second.book()).json()).toEqual({ reservationId: "R123", status: "delivered" });
  });
});

// The worker without HTTP: a disk that takes saveMs for each save, and no
// backoff, so a message that failed is due again at once.
describe("one open request per message", () => {
  const ackTimeoutMs = 300;
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  async function setup(saveMs: number, send: SendToGuest) {
    const store = createMemoryStore({ persist: () => wait(saveMs) });
    const app = await buildApp({ config, store });
    const worker = startDeliveryWorker({
      config: { ...config, ackTimeoutMs, backoffBaseMs: 0, backoffCapMs: 0 },
      store,
      send,
    });
    running.push(async () => {
      const stopped = worker.stop();
      await vi.advanceTimersByTimeAsync(ackTimeoutMs * 2); // the open sends end on the fake clock
      await stopped;
    });
    return (reservationId: string) => app.inject({ method: "POST", url: "/bookings", payload: { ...ana, reservationId } });
  }

  it("never sends a message again while an earlier request for it is still open", async () => {
    const open = new Set<string>();
    let sends = 0;
    let overlaps = 0;
    // A guest that never answers. Here a cut off request takes two ticks to end,
    // so a tick always finds the lease over while the request is still open.
    const book = await setup(3, async ({ messageId }, timeoutMs) => {
      sends++;
      if (open.has(messageId)) overlaps++;
      open.add(messageId);
      await wait(timeoutMs + 2 * config.workerIntervalMs);
      open.delete(messageId);
      throw new Error("timed out");
    });

    const posts = [];
    for (let i = 0; i < 12; i++) {
      posts.push(book(`R${i}`));
      await vi.advanceTimersByTimeAsync(70);
    }
    await vi.advanceTimersByTimeAsync(3000);

    expect((await Promise.all(posts)).every((r) => r.statusCode === 202)).toBe(true);
    expect(sends).toBeGreaterThan(100);
    expect(overlaps).toBe(0);
  });

  it("starts the lease at the claim, and gives the request what is left of it", async () => {
    const saveMs = 50;
    const timeouts: number[] = [];
    // The guest takes every request but never acks. So each later tick first
    // saves an expired lease, and only then claims.
    const book = await setup(saveMs, async (_message, timeoutMs) => void timeouts.push(timeoutMs));

    const post = book("R123");
    await vi.advanceTimersByTimeAsync(2000);

    expect((await post).statusCode).toBe(202);
    expect(timeouts.length).toBeGreaterThanOrEqual(3);
    // Only the save of the claim itself comes off the lease. The first claim is
    // left out: it also waited for the save of the booking.
    expect(new Set(timeouts.slice(1))).toEqual(new Set([ackTimeoutMs - saveMs]));
  });
});

describe("webhook signature", () => {
  const body = JSON.stringify({ messageId: "m1", confirmationCode: code, reservationId: "R123" });

  // no_ack, so the device does not try to call a booking server that is not there.
  function setup() {
    const guest = buildGuestSim({ serverUrl: "http://unused.invalid", secret: "right-secret", mode: "no_ack" });
    const deliver = (payload: string, signature?: string) =>
      guest.inject({
        method: "POST",
        url: "/webhook",
        headers: { "content-type": "application/json", ...(signature && { "x-signature": signature }) },
        payload,
      });
    const inbox = async () => (await guest.inject({ method: "GET", url: "/inbox" })).json();
    return { deliver, inbox };
  }

  it("lets the guest device accept a message signed with the shared secret", async () => {
    const { deliver, inbox } = setup();

    expect((await deliver(body, sign(body, "right-secret"))).statusCode).toBe(200);
    expect(await inbox()).toHaveLength(1);
  });

  it("makes the guest device refuse a message that is unsigned, forged or changed", async () => {
    const { deliver, inbox } = setup();
    const changed = body.replace(code, "zzzzz");

    expect((await deliver(body)).statusCode).toBe(401);
    expect((await deliver(body, sign(body, "wrong-secret"))).statusCode).toBe(401);
    expect((await deliver(changed, sign(body, "right-secret"))).statusCode).toBe(401);
    expect(await inbox()).toEqual([]);
  });
});

describe("deliveries by messageId", () => {
  async function setup() {
    const store = createMemoryStore();
    const app = await buildApp({ config, store, generateCode: () => code });
    await app.inject({ method: "POST", url: "/bookings", payload: ana });
    const messageId = (await store.getByCode(code))!.delivery.messageId;
    const ack = (id: string) => app.inject({ method: "POST", url: `/deliveries/${id}/ack` });
    const status = (id: string) => app.inject({ method: "GET", url: `/deliveries/${id}` });
    return { store, messageId, ack, status };
  }

  it("shows where a delivery stands, without the confirmation code", async () => {
    const { messageId, ack, status } = await setup();

    const before = await status(messageId);
    await ack(messageId);
    const after = await status(messageId);

    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({
      messageId,
      reservationId: "R123",
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: expect.any(String),
      deliveredAt: null,
    });
    expect(after.json()).toMatchObject({ status: "delivered", deliveredAt: expect.any(String) });
    expect(before.body + after.body).not.toContain(code);
  });

  it("returns 404 for the status of a messageId that does not exist", async () => {
    const { status } = await setup();

    expect((await status("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });

  it("marks the delivery as delivered, and can be repeated", async () => {
    const { store, messageId, ack } = await setup();

    const first = await ack(messageId);
    const deliveredAt = (await store.getByCode(code))!.delivery.deliveredAt;
    const second = await ack(messageId);

    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ messageId, status: "delivered" });
    expect(second.statusCode).toBe(200);
    expect((await store.getByCode(code))!.delivery).toMatchObject({ status: "delivered", deliveredAt });
  });

  it("returns 404 for a messageId that does not exist", async () => {
    const { ack } = await setup();

    expect((await ack("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });
});
