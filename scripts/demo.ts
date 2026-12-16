// npm run demo: one booking, a flaky guest and a contact change. Both servers run in this process, nothing leaves this machine.
import { setTimeout as sleep } from "node:timers/promises";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createWebhookChannel, type GuestMessage } from "../src/delivery/webhookChannel";
import { startDeliveryWorker } from "../src/delivery/worker";
import { generateCode } from "../src/domain/code";
import { buildGuestSim } from "../src/guest-sim/server";
import { createMemoryStore } from "../src/store/MemoryStore";

// Shorter waits than the real defaults, so the demo takes seconds, not minutes.
const config = { ...loadConfig({}), workerIntervalMs: 250, ackTimeoutMs: 2000, backoffBaseMs: 500, backoffCapMs: 2000 };

const startedAt = Date.now();
function say(who: string, text: string) {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(5);
  console.log(`${seconds}s  ${who.padEnd(8)}${text}`);
}
const step = (title: string) => console.log(`\n== ${title}`);

async function call<T>(method: string, url: string, body?: object) {
  const response = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as T };
}

// Asks again every 100 ms until the answer is the one we wait for.
async function until<T>(ask: () => Promise<T>, done: (answer: T) => boolean): Promise<T> {
  for (;;) {
    const answer = await ask();
    if (done(answer)) return answer;
    await sleep(100);
  }
}

setTimeout(() => {
  console.error("The demo did not finish in 60 seconds.");
  process.exit(1);
}, 60_000).unref();

// --- start the booking API, its delivery worker and the guest device

let code = ""; // remembered here, because the API never returns it
const store = createMemoryStore();
const app = await buildApp({
  config,
  store,
  generateCode: () => (code = generateCode()),
  onContactChange: (delivery) => worker.cutOpen(delivery),
});
const api = await app.listen({ port: 0, host: "127.0.0.1" });
const guest = buildGuestSim({ serverUrl: api, secret: config.webhookSecret, mode: "offline" });
const device = await guest.listen({ port: 0, host: "127.0.0.1" });
const worker = startDeliveryWorker({
  config,
  store,
  channels: {
    sms: createWebhookChannel(`${device}/sms`, config.webhookSecret),
    email: createWebhookChannel(`${device}/email`, config.webhookSecret),
  },
  // The worker's own log lines, printed as plain text instead of JSON.
  log: {
    info(details: unknown, message?: string) {
      const { attempt, channel, reason } = details as { attempt: number; channel?: string; reason?: string };
      say("worker", `attempt ${attempt}: ${message}${channel ? ` by ${channel}` : ""}${reason ? ` (${reason})` : ""}`);
    },
    error: (_details: unknown, message?: string) => say("worker", `ERROR: ${message}`),
  },
});

interface DeliveryStatus {
  status: string;
  attempts: number;
  lastError: string | null;
}
const inbox = async () => (await call<GuestMessage[]>("GET", `${device}/inbox`)).body;

say("demo", `booking API on ${api}, guest device on ${device}`);
say("demo", `ack timeout ${config.ackTimeoutMs} ms, retry backoff ${config.backoffBaseMs} to ${config.backoffCapMs} ms`);

// --- the story

step("1. The guest device is offline. A booking comes in.");
const booking = { reservationId: "R-1001", guest: { channel: "email", address: "ana@example.com" } };
const created = await call("POST", `${api}/bookings`, booking);
say("client", `POST /bookings -> ${created.status} ${JSON.stringify(created.body)}  (no code in the answer)`);
const { messageId } = (await store.getByCode(code))!.delivery;
const delivery = async () => (await call<DeliveryStatus>("GET", `${api}/deliveries/${messageId}`)).body;

const failing = await until(delivery, (d) => d.attempts >= 3 && d.status === "pending");
say("client", `GET /deliveries/:messageId -> ${failing.status}, ${failing.attempts} attempts, last error: ${failing.lastError}`);

step("2. The guest changes the contact from email to SMS, still offline.");
const sms = { channel: "sms", address: "+573001234567" };
const changed = await call("PUT", `${api}/bookings/${booking.reservationId}/contact`, sms);
say("client", `PUT /bookings/${booking.reservationId}/contact -> ${changed.status} ${JSON.stringify(changed.body)}`);
await until(delivery, (d) => d.attempts > failing.attempts);

step("3. The device comes back, but the first ack it sends gets lost.");
await call("POST", `${device}/admin/mode`, { mode: "lose_first_ack" });
const [message] = await until(inbox, (messages) => messages.length > 0);
say("guest", `sees the confirmation by ${message?.channel} to ${message?.to}: code ${message?.confirmationCode}. Its ack is lost.`);

const delivered = await until(delivery, (d) => d.status === "delivered");
say("client", `GET /deliveries/:messageId -> ${delivered.status} after ${delivered.attempts} attempts`);

step("4. What everyone sees at the end.");
say("guest", `inbox has ${(await inbox()).length} message. The repeat was acked, not shown again.`);
const lookup = await call("GET", `${api}/${message?.confirmationCode}`);
say("client", `GET /${message?.confirmationCode} -> ${lookup.status} ${JSON.stringify(lookup.body)}`);
const again = await call("POST", `${api}/bookings`, { ...booking, guest: sms });
say("client", `POST /bookings again -> ${again.status} ${JSON.stringify(again.body)}  (same booking, no new code)`);

await worker.stop();
await guest.close();
await app.close();
