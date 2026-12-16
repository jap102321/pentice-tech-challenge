import type { Channel } from "../domain/contact";
import { SIGNATURE_HEADER, sign } from "./signature";

export interface GuestMessage {
  messageId: string;
  confirmationCode: string;
  reservationId: string;
  channel: Channel;
  to: string;
  contactVersion: number; // the ack sends it back
}

// Resolves on a 2xx. Rejects on anything else, when the signal aborts, or with no answer after timeoutMs.
export type SendToGuest = (message: GuestMessage, timeoutMs: number, signal: AbortSignal) => Promise<void>;

export type GuestChannels = Record<Channel, SendToGuest>;

// SMS and email are both simulated with a signed webhook, each one with its own URL.
export function createWebhookChannel(url: string, secret: string): SendToGuest {
  return async (message, timeoutMs, signal) => {
    const body = JSON.stringify(message);
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
      method: "POST",
      // The signature proves that the message is ours and was not changed on the way.
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(body, secret) },
      body,
      signal: AbortSignal.any([signal, timeout]),
    });
    await response.body?.cancel(); // only the status matters
    timeout.throwIfAborted(); // read here so it stays in memory: any() may not keep it, and then it would never fire
    if (!response.ok) throw new Error(`guest device answered ${response.status}`);
  };
}
