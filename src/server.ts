import { buildApp } from "./app";
import { loadConfig } from "./config";
import { createMemoryStore } from "./store/MemoryStore";

const config = loadConfig();
const app = await buildApp({ config, store: createMemoryStore(), logger: true });

await app.listen({ port: config.port });
