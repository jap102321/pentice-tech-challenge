import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config";
import type { BookingStore, Delivery } from "../store/BookingStore";
import { backoffMs } from "./backoff";
import type { GuestChannels } from "./webhookChannel";

export interface WorkerDeps {
  config: Pick<Config, "workerIntervalMs" | "ackTimeoutMs" | "backoffBaseMs" | "backoffCapMs">;
  store: BookingStore;
  channels: GuestChannels;
  now?: () => number;
  log?: Pick<FastifyBaseLogger, "info" | "error">;
}

interface OpenAttempt {
  messageId: string;
  attempt: number;
  controller: AbortController;
  done: Promise<void>;
}

// Sends the pending deliveries and retries them until acked, also the ones an earlier process left in the store.
export function startDeliveryWorker({ config, store, channels, now = Date.now, log }: WorkerDeps) {
  // The attempts still running in this process. By attempt, so an old one that ends can't remove a newer one.
  const sending = new Map<string, OpenAttempt>();
  const keyOf = ({ messageId, attempts }: Delivery) => `${messageId} ${attempts}`;
  let timer: NodeJS.Timeout | undefined;
  let ticking = Promise.resolve();
  let stopped = false;

  const retryAt = ({ attempts, attemptsAtContactChange }: Delivery) =>
    now() + backoffMs(attempts - attemptsAtContactChange, config.backoffBaseMs, config.backoffCapMs);

  // After a contact change, the open requests up to this attempt go to the old contact. A later one goes to the new.
  function cutOpen({ messageId, attempts }: Delivery) {
    for (const open of sending.values()) {
      if (open.messageId === messageId && open.attempt <= attempts) open.controller.abort(new Error("the contact changed"));
    }
  }

  async function tick() {
    await retryExpired();
    await sendDue();
  }

  async function retryExpired() {
    for (const delivery of await store.listExpiredLeases(now())) {
      const { messageId, attempts } = delivery;
      // Its request is still open and reports its own failure. A retry now could open a second one.
      if (sending.has(keyOf(delivery))) continue;
      log?.info({ messageId, attempt: attempts }, "no ack, will retry");
      await store.retryLater(messageId, attempts, retryAt(delivery), "no ack before the lease ended");
    }
  }

  // Limit: one batch of up to 50 per tick, so about 100 sends per second with the default interval.
  async function sendDue() {
    const claimedAt = now(); // the lease starts here, so read the clock right before the claim
    // Claimed before it is sent, so no other tick can pick it.
    for (const delivery of await store.claimDueDeliveries(claimedAt, claimedAt + config.ackTimeoutMs)) {
      const { messageId, attempts } = delivery;
      cutOpen(delivery); // only a contact change makes a delivery due while a request for it is open
      const controller = new AbortController();
      // Not awaited, so a slow guest does not hold the rest, and no contact change gets in between claim and send.
      const done = deliver(delivery, controller.signal)
        .catch((error) => log?.error({ err: error, messageId }, "delivery attempt crashed"))
        .finally(() => sending.delete(keyOf(delivery)));
      sending.set(keyOf(delivery), { messageId, attempt: attempts, controller, done });
    }
  }

  async function deliver(delivery: Delivery, signal: AbortSignal) {
    const { messageId, code, reservationId, contact, contactVersion, attempts, leaseUntil } = delivery;
    const { channel, address: to } = contact;
    log?.info({ messageId, attempt: attempts, channel }, "sending confirmation");
    try {
      // The lease is the only deadline: the request gets what is left of it.
      const timeLeft = Math.max(0, leaseUntil! - now());
      const message = { messageId, confirmationCode: code, reservationId, channel, to, contactVersion };
      await channels[channel](message, timeLeft, signal);
      // A 2xx is not an ack: the delivery stays in_flight until the ack arrives or the lease ends.
    } catch (error) {
      const reason = reasonOf(error);
      log?.info({ messageId, attempt: attempts, reason }, "send failed, will retry");
      await store.retryLater(messageId, attempts, retryAt(delivery), reason);
    }
  }

  // Each tick is scheduled when the one before it ends, so ticks never overlap.
  function schedule() {
    timer = setTimeout(() => {
      ticking = tick()
        .catch((error) => log?.error({ err: error }, "delivery worker tick failed"))
        .then(() => {
          if (!stopped) schedule();
        });
    }, config.workerIntervalMs);
  }
  schedule();

  return {
    cutOpen,
    // Stops the loop and waits for the sends that are already on their way.
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await ticking;
      await Promise.all([...sending.values()].map((open) => open.done));
    },
  };
}

// fetch hides the real reason in error.cause. For "localhost" its message is empty, so fall back to the code.
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { message?: string; code?: string } | undefined;
  const reason = cause?.message || cause?.code;
  return reason ? `${error.message}: ${reason}` : error.message;
}
