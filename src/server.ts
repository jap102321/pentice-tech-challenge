import { buildApp } from "./app";
import { loadConfig } from "./config";
import { DEV_WEBHOOK_SECRET } from "./delivery/signature";
import { createWebhookChannel } from "./delivery/webhookChannel";
import { startDeliveryWorker } from "./delivery/worker";
import { createFileStore } from "./store/FileStore";
import { createMemoryStore } from "./store/MemoryStore";

const config = loadConfig();
// The file store is the default, so a restart does not lose pending deliveries.
const store = config.store === "file" ? await createFileStore(config.storeFile) : createMemoryStore();
const app = await buildApp({ config, store, logger: true, onContactChange: (delivery) => worker.cutOpen(delivery) });
if (config.webhookSecret === DEV_WEBHOOK_SECRET) {
  app.log.warn("using the default dev webhook secret, set WEBHOOK_SECRET outside local runs");
}

const worker = startDeliveryWorker({
  config,
  store,
  channels: {
    sms: createWebhookChannel(config.guestSmsUrl, config.webhookSecret),
    email: createWebhookChannel(config.guestEmailUrl, config.webhookSecret),
  },
  log: app.log,
});
app.addHook("onClose", () => worker.stop());

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ port: config.port });
