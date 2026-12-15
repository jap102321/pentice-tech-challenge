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
  const sending = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let ticking = Promise.resolve();
  let stopped = false;

  const retryAt = (attempts: number) => now() + backoffMs(attempts, config.backoffBaseMs, config.backoffCapMs);

  async function tick() {
    const time = now();

    // Sent, but no ack came before the lease ended: that attempt failed.
    for (const expired of await store.listExpiredLeases(time)) {
      log?.info({ messageId: expired.messageId, attempt: expired.attempts }, "no ack, will retry");
      await store.retryLater(expired.messageId, expired.attempts, retryAt(expired.attempts), "no ack before the lease ended");
    }

    // The claim marks each delivery in_flight BEFORE it is sent, so the next
    // tick can't pick the same message while it is still on its way. That is
    // why the sends are not awaited here: one slow guest does not hold the rest.
    // ponytail: no limit on parallel sends. Claim in batches if the volume grows.
    for (const delivery of await store.claimDueDeliveries(time, time + config.ackTimeoutMs)) {
      const attempt = deliver(delivery)
        .catch((error) => log?.error({ err: error, messageId: delivery.messageId }, "delivery attempt crashed"))
        .finally(() => sending.delete(attempt));
      sending.add(attempt);
    }
  }

  async function deliver(delivery: Delivery) {
    const { messageId, attempts } = delivery;
    log?.info({ messageId, attempt: attempts }, "sending confirmation");
    try {
      await send({ messageId, confirmationCode: delivery.code, reservationId: delivery.reservationId });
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
      await Promise.all(sending);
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
