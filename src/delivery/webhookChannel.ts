import { SIGNATURE_HEADER, sign } from "./signature";

export interface GuestMessage {
  messageId: string;
  confirmationCode: string;
  reservationId: string;
}

// Sends one message to the guest device. Resolves on a 2xx, rejects on anything
// else, also when there is no answer after timeoutMs.
export type SendToGuest = (message: GuestMessage, timeoutMs: number) => Promise<void>;

export function createWebhookChannel(url: string, secret: string): SendToGuest {
  return async (message, timeoutMs) => {
    const body = JSON.stringify(message);
    const response = await fetch(url, {
      method: "POST",
      // Signed, so the device can tell the message is from us and was not changed on the way.
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(body, secret) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel(); // only the status matters
    if (!response.ok) throw new Error(`guest device answered ${response.status}`);
  };
}
