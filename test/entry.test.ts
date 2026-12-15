import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { scripts } from "../package.json";

// These tests start the real entry files, each one in its own process.
const options = { timeout: 30_000 };
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

function start(file: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--import", "tsx", file], { env: { ...process.env, ...env } });
  const exited = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  // SIGKILL: the process gets no chance to clean up.
  const kill = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  onTestFinished(kill);
  return { exited, kill, output: () => output };
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

describe("npm run guest", () => {
  const file = scripts.guest.split(" ").at(-1)!;

  it("starts the guest device", options, async () => {
    const port = await freePort();
    start(file, { GUEST_PORT: port });

    await eventually(async () => expect((await fetch(`http://localhost:${port}/inbox`)).status).toBe(200));
  });

  it("does not start on a bad number", options, async () => {
    const guest = start(file, { GUEST_PORT: await freePort(), GUEST_SLOW_MS: "6s" });

    expect((await guest.exited)[0]).toBe(1);
    expect(guest.output()).toContain("GUEST_SLOW_MS must be a whole number");
  });
});

describe("npm run dev", () => {
  it("warns once when it runs with the default dev secret", options, async () => {
    const api = start("src/server.ts", { PORT: await freePort(), STORE: "memory", WEBHOOK_SECRET: undefined });

    await eventually(() => expect(api.output()).toContain("Server listening"));
    expect(api.output().match(/default dev webhook secret/g)).toHaveLength(1);
  });
});
