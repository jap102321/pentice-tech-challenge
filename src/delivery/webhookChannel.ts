export interface GuestMessage {
  messageId: string;
  confirmationCode: string;
  reservationId: string;
}

// Sends one message to the guest device. Resolves on a 2xx, rejects on anything else.
export type SendToGuest = (message: GuestMessage) => Promise<void>;

export function createWebhookChannel(url: string, timeoutMs: number): SendToGuest {
  return async (message) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel(); // only the status matters
    if (!response.ok) throw new Error(`guest device answered ${response.status}`);
  };
}
