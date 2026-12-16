import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config";
import type { BookingStore, Delivery } from "../store/BookingStore";
import { backoffMs } from "./backoff";
import type { SendToGuest } from "./webhookChannel";

export interface WorkerDeps {
  config: Pick<Config, "workerIntervalMs" | "ackTimeoutMs" | "backoffBaseMs" | "backoffCapMs">;
  store: BookingStore;
  send: SendToGuest;
  now?: () => number;
  log?: Pick<FastifyBaseLogger, "info" | "error">;
}

// Sends the pending deliveries and retries them until acked, also the ones an earlier process left in the store.
export function startDeliveryWorker({ config, store, send, now = Date.now, log }: WorkerDeps) {
  const sending = new Map<string, Promise<void>>(); // the attempts still running in this process, by messageId
  let timer: NodeJS.Timeout | undefined;
  let ticking = Promise.resolve();
  let stopped = false;

  const retryAt = (attempts: number) => now() + backoffMs(attempts, config.backoffBaseMs, config.backoffCapMs);

  async function tick() {
    await retryExpired();
    await sendDue();
  }

  async function retryExpired() {
    for (const { messageId, attempts } of await store.listExpiredLeases(now())) {
      // Its request is still open and reports its own failure. A retry now could open a second one.
      if (sending.has(messageId)) continue;
      log?.info({ messageId, attempt: attempts }, "no ack, will retry");
      await store.retryLater(messageId, attempts, retryAt(attempts), "no ack before the lease ended");
    }
  }

  // Limit: one batch of up to 50 per tick, so about 100 sends per second with the default interval.
  async function sendDue() {
    const claimedAt = now(); // the lease starts here, so read the clock right before the claim
    // Claimed before it is sent, so no other tick can pick it. Not awaited, so a slow guest does not hold the rest.
    for (const delivery of await store.claimDueDeliveries(claimedAt, claimedAt + config.ackTimeoutMs)) {
      const { messageId } = delivery;
      const attempt = deliver(delivery)
        .catch((error) => log?.error({ err: error, messageId }, "delivery attempt crashed"))
        .finally(() => sending.delete(messageId));
      sending.set(messageId, attempt);
    }
  }

  async function deliver(delivery: Delivery) {
    const { messageId, code, reservationId, contactVersion, attempts, leaseUntil } = delivery;
    log?.info({ messageId, attempt: attempts }, "sending confirmation");
    try {
      // The lease is the only deadline: the request gets what is left of it.
      const timeLeft = Math.max(0, leaseUntil! - now());
      await send({ messageId, confirmationCode: code, reservationId, contactVersion }, timeLeft);
      // A 2xx is not an ack: the delivery stays in_flight until the ack arrives or the lease ends.
    } catch (error) {
      const reason = reasonOf(error);
      log?.info({ messageId, attempt: attempts, reason }, "send failed, will retry");
      await store.retryLater(messageId, attempts, retryAt(attempts), reason);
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
    // Stops the loop and waits for the sends that are already on their way.
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await ticking;
      await Promise.all(sending.values());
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
