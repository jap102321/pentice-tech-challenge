import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { sign } from "../src/delivery/signature";
import { createWebhookChannel, type GuestMessage, type SendToGuest } from "../src/delivery/webhookChannel";
import { startDeliveryWorker } from "../src/delivery/worker";
import type { Channel, Contact } from "../src/domain/contact";
import { buildGuestSim, type Mode } from "../src/guest-sim/server";
import { type BookingStore, pendingDelivery } from "../src/store/BookingStore";
import { createFileStore } from "../src/store/FileStore";
import { createMemoryStore } from "../src/store/MemoryStore";
import { tempStoreFile } from "./tempStoreFile";

const ana = { reservationId: "R123", guest: "ana@example.com" };
const code = "ab12z"; // every test here makes one booking, with this code
const theMessage = {
  messageId: expect.any(String),
  confirmationCode: code,
  reservationId: "R123",
  channel: "email",
  to: "ana@example.com",
  contactVersion: 1,
};
const sms: Contact = { channel: "sms", address: "+573001234567" };
const theSms = { ...theMessage, channel: "sms", to: sms.address, contactVersion: 2 };

// Short waits, so retries fit in a test. No real rate limit, because the tests poll GET /:code.
const config = {
  ...loadConfig({}),
  workerIntervalMs: 10,
  ackTimeoutMs: 200,
  backoffBaseMs: 10,
  backoffCapMs: 40,
  rateLimitMax: 100_000,
};

// The clock is fake and only moves when a test moves it. HTTP between the servers is real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

// vi.waitFor moves the fake clock by `interval` before each check, so the worker keeps ticking.
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 20 });

const running: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  vi.useRealTimers();
});

// Booking server, worker and guest device on localhost, talking over HTTP.
async function start(options: { mode?: Mode; slowMs?: number; store?: BookingStore } = {}) {
  const store = options.store ?? createMemoryStore();
  const app = await buildApp({
    config,
    store,
    generateCode: () => code,
    onContactChange: (delivery) => worker.cutOpen(delivery),
  });
  const appUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const { mode, slowMs } = options;
  const guest = buildGuestSim({ serverUrl: appUrl, secret: config.webhookSecret, mode, slowMs });
  const guestUrl = await guest.listen({ port: 0, host: "127.0.0.1" });
  const sent: GuestMessage[] = []; // every send the worker starts, also the ones that fail
  const channel = (name: Channel): SendToGuest => {
    const send = createWebhookChannel(`${guestUrl}/${name}`, config.webhookSecret);
    return (message, ...rest) => {
      sent.push(message);
      return send(message, ...rest);
    };
  };
  const worker = startDeliveryWorker({ config, store, channels: { sms: channel("sms"), email: channel("email") } });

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
    sent,
    changeContact: (contact: Contact) => app.inject({ method: "PUT", url: "/bookings/R123/contact", payload: contact }),
    guestContact: async () => (await app.inject({ method: "GET", url: `/${code}` })).json().guest,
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

    // The server had sent again, but the first message had arrived and its late ack counted.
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
    // Every change is already in the file, so for the data this stop is like a crash.
    await first.stop();

    // Second instance: all it has is the file.
    const second = await start({ mode: "online", store: await createFileStore(file) });

    await eventually(async () => expect((await second.delivery()).status).toBe("delivered"));
    expect(await second.inbox()).toEqual([theMessage]);
    expect((await second.book()).json()).toEqual({ reservationId: "R123", status: "delivered" });
  });
});

describe("contact change", () => {
  it("delivers only to the new contact when the guest comes back after a change", async () => {
    const { book, changeContact, delivery, inbox, sent, setMode } = await start({ mode: "offline" });
    await book();
    await eventually(async () => expect((await delivery()).attempts).toBeGreaterThanOrEqual(2));

    expect((await changeContact(sms)).json()).toEqual({ reservationId: "R123", status: "pending", contactVersion: 2 });
    const before = sent.length;
    await setMode("online");

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(await inbox()).toEqual([theSms]); // nothing on email
    expect(sent.slice(before)).toEqual([theSms]);
    expect(new Set(sent.map((m) => m.messageId)).size).toBe(1); // each address drops repeats by it
  });

  it("shows the code to the new contact also when the old one got it and never acked, once on each", async () => {
    const { book, changeContact, delivery, inbox, sent, setMode } = await start({ mode: "no_ack" });
    await book();
    await eventually(async () => expect(await inbox()).toEqual([theMessage]));

    await changeContact(sms);
    const before = sent.length;
    await eventually(async () => expect(sent.length).toBeGreaterThanOrEqual(before + 2)); // repeats to the new contact
    await setMode("online");

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(await inbox()).toEqual([theMessage, theSms]);
  });

  it("does not show the message again when the contact changes and then changes back", async () => {
    const { book, changeContact, delivery, inbox, sent, setMode } = await start({ mode: "no_ack" });
    await book();
    await eventually(async () => expect(await inbox()).toEqual([theMessage]));

    await changeContact(sms);
    await changeContact({ channel: "email", address: ana.guest });
    await setMode("online");

    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(sent.at(-1)).toEqual({ ...theMessage, contactVersion: 3 }); // sent again to the first contact, and acked as a repeat
    expect((await inbox()).filter((m: GuestMessage) => m.to === ana.guest)).toEqual([theMessage]);
  });

  it("sends nothing when the contact changes after the ack", async () => {
    const { book, changeContact, delivery, guestContact, sent } = await start();
    await book();
    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    const delivered = await delivery();

    expect((await changeContact(sms)).json()).toEqual({ reservationId: "R123", status: "delivered", contactVersion: 1 });
    await vi.advanceTimersByTimeAsync(config.ackTimeoutMs * 2);

    expect(await guestContact()).toEqual(sms);
    expect(await delivery()).toEqual(delivered);
    expect(sent).toEqual([theMessage]);
  });

  // With the file store every write really waits, so the changes pile up on the mutex. No tick runs among them.
  it("sends only to the last one of 50 different contacts that arrive at once", async () => {
    const { book, changeContact, delivery, guestContact, inbox, sent } = await start({
      store: await createFileStore(await tempStoreFile()),
    });
    await book();
    const contacts = Array.from({ length: 50 }, (_, i): Contact => ({ channel: "sms", address: `+57300123450${i}` }));

    const versions = (await Promise.all(contacts.map(changeContact))).map((r) => r.json().contactVersion);

    expect([...versions].sort((a, b) => a - b)).toEqual(contacts.map((_, i) => i + 2)); // 2 to 51, each one once
    const last = contacts[versions.indexOf(51)]!;
    expect(await guestContact()).toEqual(last);
    await eventually(async () => expect((await delivery()).status).toBe("delivered"));
    expect(sent).toEqual([{ ...theSms, to: last.address, contactVersion: 51 }]);
    expect(await inbox()).toEqual(sent);
  });

  it("goes on to the new contact when a new instance starts on the same file", async () => {
    const file = await tempStoreFile();
    const first = await start({ mode: "offline", store: await createFileStore(file) });
    await first.book();
    await eventually(async () => expect((await first.delivery()).attempts).toBeGreaterThanOrEqual(1));
    await first.changeContact(sms);
    await first.stop();

    const second = await start({ store: await createFileStore(file) });

    await eventually(async () => expect((await second.delivery()).status).toBe("delivered"));
    expect(second.sent).toEqual([theSms]);
    expect(await second.inbox()).toEqual([theSms]);
  });

  it("starts with short delays for the new contact, also after many attempts to the old one", async () => {
    const booking = { code, reservationId: "R123", guest: sms, createdAt: Date.now() };
    const delivery = { ...pendingDelivery(booking), attempts: 20, attemptsAtContactChange: 20 };
    const store = createMemoryStore({ records: [{ booking, delivery }] });
    const fail = () => Promise.reject(new Error("offline"));
    const worker = startDeliveryWorker({
      config: { ...config, backoffCapMs: 1_000_000_000 },
      store,
      channels: { sms: fail, email: fail },
    });
    running.push(() => worker.stop());

    await vi.advanceTimersByTimeAsync(config.workerIntervalMs); // one tick

    const failed = (await store.getDelivery(delivery.messageId))!;
    expect(failed).toMatchObject({ status: "pending", attempts: 21, lastError: "offline" });
    expect(failed.nextAttemptAt - Date.now()).toBeLessThanOrEqual(config.backoffBaseMs);
  });
});

// The worker without HTTP. Each save takes saveMs (with 0 it needs no clock), and with no backoff a failed message is due at once.
describe("one open request per message", () => {
  const ackTimeoutMs = 300;
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  async function setup(saveMs: number, send: SendToGuest) {
    const store = createMemoryStore({ persist: saveMs ? () => wait(saveMs) : undefined });
    const app = await buildApp({ config, store, onContactChange: (delivery) => worker.cutOpen(delivery) });
    const worker = startDeliveryWorker({
      config: { ...config, ackTimeoutMs, backoffBaseMs: 0, backoffCapMs: 0 },
      store,
      channels: { sms: send, email: send },
    });
    running.push(async () => {
      const stopped = worker.stop();
      await vi.advanceTimersByTimeAsync(ackTimeoutMs * 2); // the open sends end on the fake clock
      await stopped;
    });
    return {
      store,
      worker,
      book: (reservationId: string) => app.inject({ method: "POST", url: "/bookings", payload: { ...ana, reservationId } }),
      changeContact: (contact = sms) => app.inject({ method: "PUT", url: "/bookings/R123/contact", payload: contact }),
      stop: () => worker.stop(),
    };
  }

  // One booking, sent to the old contact and then to the new one. A request ends only when the test ends it.
  async function twoOpenRequests() {
    const requests: Array<{ to: string; signal: AbortSignal; end: () => void }> = [];
    const { book, changeContact, stop } = await setup(1, ({ to }, _timeoutMs, signal) =>
      new Promise((_done, fail) => requests.push({ to, signal, end: () => fail(new Error("ended")) })),
    );
    running.unshift(async () => requests.forEach((request) => request.end()));
    const post = book("R123");
    await vi.advanceTimersByTimeAsync(50);
    expect((await post).statusCode).toBe(202);
    expect(requests.map((r) => [r.to, r.signal.aborted])).toEqual([["ana@example.com", false]]);

    const put = changeContact();
    await vi.advanceTimersByTimeAsync(50);
    expect((await put).statusCode).toBe(200);
    return { book, requests, stop };
  }

  it("aborts only the open request to the old contact when it sends to the new one", async () => {
    const { book, requests } = await twoOpenRequests();
    const other = book("R456"); // another booking does not touch the requests of the first one
    await vi.advanceTimersByTimeAsync(50);
    expect((await other).statusCode).toBe(202);

    expect(requests.map((r) => [r.to, r.signal.aborted])).toEqual([
      ["ana@example.com", true],
      [sms.address, false],
      ["ana@example.com", false],
    ]);
  });

  // Two bookings, each with a request open. Only the first one changes its contact. The clock stands still, so no tick runs unless the test moves it.
  async function twoBookings() {
    const signals: AbortSignal[] = [];
    const service = await setup(0, async (_message, timeoutMs, signal) => {
      signals.push(signal);
      await wait(timeoutMs);
    });
    await service.book("R123");
    await service.book("R456");
    await vi.advanceTimersByTimeAsync(config.workerIntervalMs);
    const aborted = () => signals.map((signal) => signal.aborted);
    expect(aborted()).toEqual([false, false]);
    return { ...service, aborted };
  }

  it("cuts the open request to the old contact before the change is answered, with no tick in between", async () => {
    const { aborted, changeContact } = await twoBookings();

    await changeContact({ channel: "email", address: ana.guest }); // the same contact: nothing to cut
    expect(aborted()).toEqual([false, false]);

    expect((await changeContact()).statusCode).toBe(200);
    expect(aborted()).toEqual([true, false]);
  });

  it("does not cut the request to the new contact when the cut comes late", async () => {
    const { aborted, store, worker } = await twoBookings();
    const changed = (await store.changeContact("R123", sms, Date.now()))!; // straight to the store, so nothing is cut yet
    expect(aborted()).toEqual([false, false]);

    await vi.advanceTimersByTimeAsync(config.workerIntervalMs); // the tick cuts the old request and sends the new one
    expect(aborted()).toEqual([true, false, false]);

    worker.cutOpen(changed);
    expect(aborted()).toEqual([true, false, false]);
  });

  it("still sees the new request as open after the old one ends", async () => {
    const { requests } = await twoOpenRequests();

    requests[0]!.end();
    await vi.advanceTimersByTimeAsync(ackTimeoutMs * 2);
    expect(requests).toHaveLength(2); // its lease is over, but a third request would overlap with it

    requests[1]!.end();
    await vi.advanceTimersByTimeAsync(50);
    expect(requests.length).toBeGreaterThan(2);
    expect(requests[2]!.to).toBe(sms.address);
  });

  it("still waits for the old request on stop after the new one ends", async () => {
    const { requests, stop } = await twoOpenRequests();
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));

    requests[1]!.end();
    await vi.advanceTimersByTimeAsync(50);
    expect(stopped).toBe(false);

    requests[0]!.end();
    await vi.advanceTimersByTimeAsync(50);
    await stopping;
  });

  it("never sends a message again while an earlier request for it is still open", async () => {
    const open = new Set<string>();
    let sends = 0;
    let overlaps = 0;
    // Never answers. A cut-off request ends two ticks late, so a tick always sees the lease over and it still open.
    const { book } = await setup(3, async ({ messageId }, timeoutMs) => {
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
    // Never acks, so each later tick saves an expired lease before it claims.
    const { book } = await setup(saveMs, async (_message, timeoutMs) => void timeouts.push(timeoutMs));

    const post = book("R123");
    await vi.advanceTimersByTimeAsync(2000);

    expect((await post).statusCode).toBe(202);
    expect(timeouts.length).toBeGreaterThanOrEqual(3);
    // Only the claim's own save comes off the lease. The first claim also waited for the booking's save.
    expect(new Set(timeouts.slice(1))).toEqual(new Set([ackTimeoutMs - saveMs]));
  });
});

describe("webhook channel", () => {
  const message = { ...theMessage, messageId: "m1", channel: "email" } as GuestMessage;

  // A device that takes the request and never answers.
  async function setup() {
    const server = createServer().listen(0, "127.0.0.1");
    running.push(async () => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, "listening");
    const send = createWebhookChannel(`http://127.0.0.1:${(server.address() as AddressInfo).port}/email`, "secret");
    return { send, request: once(server, "request") as Promise<[IncomingMessage]> };
  }

  it("cuts the connection when the attempt is aborted", async () => {
    const { send, request } = await setup();
    const controller = new AbortController();
    const sending = send(message, 60_000, controller.signal);
    const closed = once((await request)[0].socket, "close");

    controller.abort(new Error("the contact changed"));

    await expect(sending).rejects.toThrow("the contact changed");
    await closed;
  });

  it("gives up when the time is over", async () => {
    const { send } = await setup();

    await expect(send(message, 50, new AbortController().signal)).rejects.toThrow("timeout");
  });
});

describe("webhook signature", () => {
  const body = JSON.stringify({ ...theMessage, messageId: "m1" });

  // no_ack, so the device does not try to call a booking server that is not there.
  function setup() {
    const guest = buildGuestSim({ serverUrl: "http://unused.invalid", secret: "right-secret", mode: "no_ack" });
    const deliver = (payload: string, signature?: string) =>
      guest.inject({
        method: "POST",
        url: "/email",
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

describe("guest device", () => {
  function setup() {
    const guest = buildGuestSim({ serverUrl: "http://unused.invalid", secret: "right-secret", mode: "no_ack" });
    const receive = (url: string, message: object) => {
      const payload = JSON.stringify(message);
      const headers = { "content-type": "application/json", "x-signature": sign(payload, "right-secret") };
      return guest.inject({ method: "POST", url, headers, payload });
    };
    const inbox = async () => (await guest.inject({ method: "GET", url: "/inbox" })).json();
    return { receive, inbox };
  }
  const onEmail = { ...theMessage, messageId: "m1" };
  const onSms = { ...theSms, messageId: "m1" };

  it("refuses a message on the route of the other channel", async () => {
    const { receive, inbox } = setup();

    expect((await receive("/sms", onEmail)).statusCode).toBe(400);
    expect((await receive("/email", onSms)).statusCode).toBe(400);
    expect(await inbox()).toEqual([]);
  });

  it("shows a message once on each address, whatever its contact version", async () => {
    const { receive, inbox } = setup();

    expect((await receive("/email", onEmail)).statusCode).toBe(200);
    expect((await receive("/sms", onSms)).statusCode).toBe(200);
    expect((await receive("/email", { ...onEmail, contactVersion: 3 })).statusCode).toBe(200);
    expect((await receive("/sms", onSms)).statusCode).toBe(200);
    expect(await inbox()).toEqual([onEmail, onSms]);
  });
});

describe("deliveries by messageId", () => {
  async function setup() {
    const store = createMemoryStore();
    const app = await buildApp({ config, store, generateCode: () => code });
    await app.inject({ method: "POST", url: "/bookings", payload: ana });
    const messageId = (await store.getByCode(code))!.delivery.messageId;
    const ack = (id: string, body: object = { contactVersion: 1 }) =>
      app.inject({ method: "POST", url: `/deliveries/${id}/ack`, payload: body });
    const status = (id: string) => app.inject({ method: "GET", url: `/deliveries/${id}` });
    return { app, store, messageId, ack, status };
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

  it("ignores an ack from the contact before a change, and takes the one from the new contact", async () => {
    const { app, messageId, ack, status } = await setup();
    await app.inject({ method: "PUT", url: "/bookings/R123/contact", payload: sms });
    const before = (await status(messageId)).json();

    const old = await ack(messageId, { contactVersion: 1 });
    expect(old.statusCode).toBe(200);
    expect(old.json()).toEqual({ messageId, status: "pending", ignored: true });
    expect((await status(messageId)).json()).toEqual(before);

    const current = await ack(messageId, { contactVersion: 2 });
    expect(current.json()).toEqual({ messageId, status: "delivered" });

    // Still ignored after the delivery is done, with the status it has now.
    expect((await ack(messageId, { contactVersion: 1 })).json()).toEqual({ messageId, status: "delivered", ignored: true });
  });

  it.each([[{}], [{ contactVersion: "1" }], [{ contactVersion: 1.5 }], [{ contactVersion: null }]])(
    "returns 400 for the ack body %j, and changes nothing",
    async (body) => {
      const { messageId, ack, status } = await setup();

      expect((await ack(messageId, body)).statusCode).toBe(400);
      expect((await status(messageId)).json()).toMatchObject({ status: "pending" });
    },
  );

  it("returns 400 for an ack with no body", async () => {
    const { app, messageId } = await setup();

    expect((await app.inject({ method: "POST", url: `/deliveries/${messageId}/ack` })).statusCode).toBe(400);
  });

  it("returns 404 for a messageId that does not exist", async () => {
    const { ack } = await setup();

    expect((await ack("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });
});
