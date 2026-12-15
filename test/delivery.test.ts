import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createWebhookChannel } from "../src/delivery/webhookChannel";
import { startDeliveryWorker } from "../src/delivery/worker";
import { buildGuestSim, type Mode } from "../src/guest-sim/server";
import { createMemoryStore } from "../src/store/MemoryStore";

const ana = { reservationId: "R123", guest: "ana@example.com" };

// Short timeouts, so a full delivery takes a few milliseconds of real time.
const config = { ...loadConfig({}), workerIntervalMs: 10, ackTimeoutMs: 200, backoffBaseMs: 10, backoffCapMs: 40 };

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// The real thing on localhost: booking server, worker and guest device, each
// talking over HTTP on a free port.
async function start(mode?: Mode) {
  const store = createMemoryStore();
  const app = await buildApp({ config, store });
  const appUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const guest = buildGuestSim({ serverUrl: appUrl, mode });
  const guestUrl = await guest.listen({ port: 0, host: "127.0.0.1" });
  const worker = startDeliveryWorker({
    config,
    store,
    send: createWebhookChannel(`${guestUrl}/webhook`, config.ackTimeoutMs),
  });
  cleanups.push(() => worker.stop(), () => guest.close(), () => app.close());

  return {
    book: (payload: object) => app.inject({ method: "POST", url: "/bookings", payload }),
    lookup: async (code: string) => (await app.inject({ method: "GET", url: `/${code}` })).json(),
    inbox: async () => (await guest.inject({ method: "GET", url: "/inbox" })).json(),
  };
}

describe("delivery to the guest", () => {
  it("delivers the confirmation once and ends as delivered", async () => {
    const { book, lookup, inbox } = await start();

    expect((await book(ana)).statusCode).toBe(202);

    // The code reaches the guest out-of-band, through the device.
    const [message] = await vi.waitFor(async () => {
      const messages = await inbox();
      expect(messages).toHaveLength(1);
      return messages;
    });
    expect(message).toEqual({
      messageId: expect.any(String),
      confirmationCode: expect.stringMatching(/^[a-z0-9]{5}$/),
      reservationId: "R123",
    });
    await vi.waitFor(async () => expect((await lookup(message.confirmationCode)).delivery.status).toBe("delivered"));

    // Leave time for many more ticks and a full lease: nothing is sent again.
    await sleep(config.ackTimeoutMs * 2);
    expect(await inbox()).toHaveLength(1);
    expect((await lookup(message.confirmationCode)).delivery).toEqual({
      status: "delivered",
      attempts: 1,
      deliveredAt: expect.any(String),
    });
    expect((await book(ana)).json()).toEqual({ reservationId: "R123", status: "delivered" });
  });
});

describe("POST /deliveries/:messageId/ack", () => {
  async function setup() {
    const store = createMemoryStore();
    const app = await buildApp({ config, store, generateCode: () => "ab12z" });
    await app.inject({ method: "POST", url: "/bookings", payload: ana });
    const messageId = (await store.getByCode("ab12z"))!.delivery.messageId;
    const ack = (id: string) => app.inject({ method: "POST", url: `/deliveries/${id}/ack` });
    return { store, messageId, ack };
  }

  it("marks the delivery as delivered, and can be repeated", async () => {
    const { store, messageId, ack } = await setup();

    const first = await ack(messageId);
    const deliveredAt = (await store.getByCode("ab12z"))!.delivery.deliveredAt;
    const second = await ack(messageId);

    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ messageId, status: "delivered" });
    expect(second.statusCode).toBe(200);
    expect((await store.getByCode("ab12z"))!.delivery).toMatchObject({ status: "delivered", deliveredAt });
  });

  it("returns 404 for a messageId that does not exist", async () => {
    const { ack } = await setup();

    expect((await ack("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });
});
