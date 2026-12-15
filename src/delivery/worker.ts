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

// Sends the pending deliveries and keeps retrying them until they are acked.
// It only talks to the store, so it also picks up what an earlier process left behind.
export function startDeliveryWorker({ config, store, send, now = Date.now, log }: WorkerDeps) {
  // The attempts of this process that are still running, by messageId. One ends
  // when its request is over and, if it failed, the failure is saved.
  const sending = new Map<string, Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let ticking = Promise.resolve();
  let stopped = false;

  const retryAt = (attempts: number) => now() + backoffMs(attempts, config.backoffBaseMs, config.backoffCapMs);

  async function tick() {
    // Sent, but no ack came before the lease ended: that attempt failed.
    for (const expired of await store.listExpiredLeases(now())) {
      // Its request is still open. It is being cut off and reports its own
      // failure. Putting it back here could send it again before that.
      if (sending.has(expired.messageId)) continue;
      log?.info({ messageId: expired.messageId, attempt: expired.attempts }, "no ack, will retry");
      await store.retryLater(expired.messageId, expired.attempts, retryAt(expired.attempts), "no ack before the lease ended");
    }

    // The claim marks each delivery in_flight BEFORE it is sent, so the next
    // tick can't pick the same message while it is still on its way. That is
    // why the sends are not awaited here: one slow guest does not hold the rest.
    // ponytail: no limit on parallel sends. Claim in batches if the volume grows.
    const claimedAt = now(); // read again: the saves above take time, and the lease starts here
    for (const delivery of await store.claimDueDeliveries(claimedAt, claimedAt + config.ackTimeoutMs)) {
      const { messageId } = delivery;
      const attempt = deliver(delivery)
        .catch((error) => log?.error({ err: error, messageId }, "delivery attempt crashed"))
        .finally(() => sending.delete(messageId));
      sending.set(messageId, attempt);
    }
  }

  async function deliver(delivery: Delivery) {
    const { messageId, attempts, leaseUntil } = delivery;
    log?.info({ messageId, attempt: attempts }, "sending confirmation");
    try {
      // The lease is the only deadline: the request gets what is left of it.
      const timeLeft = Math.max(0, leaseUntil! - now());
      await send({ messageId, confirmationCode: delivery.code, reservationId: delivery.reservationId }, timeLeft);
      // A 2xx only means the device got the request. The delivery stays
      // in_flight until the ack arrives or the lease ends.
    } catch (error) {
      const reason = describe(error);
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

// fetch hides the real reason (ECONNREFUSED, timeout...) in error.cause. For
// "localhost" the cause has an empty message and only a code, so fall back to it.
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { message?: string; code?: string } | undefined;
  const reason = cause?.message || cause?.code;
  return reason ? `${error.message}: ${reason}` : error.message;
}
