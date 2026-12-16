import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { scripts } from "../package.json";
import { buildGuestSim } from "../src/guest-sim/server";
import { tempStoreFile } from "./tempStoreFile";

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

  it("delivers a booking once after the server is killed and started again on the same file", options, async () => {
    const port = await freePort();
    const api = `http://127.0.0.1:${port}`;
    const secret = "not-the-default";
    const guest = buildGuestSim({ serverUrl: api, secret, mode: "offline" });
    onTestFinished(() => guest.close());
    const device = await guest.listen({ port: 0, host: "127.0.0.1" });
    const env = {
      PORT: port,
      STORE: "file",
      STORE_FILE: await tempStoreFile(),
      GUEST_SMS_URL: `${device}/sms`,
      GUEST_EMAIL_URL: `${device}/email`,
      WEBHOOK_SECRET: secret,
      WORKER_INTERVAL_MS: "20",
      ACK_TIMEOUT_MS: "1000",
      BACKOFF_BASE_MS: "10",
      BACKOFF_CAP_MS: "100",
    };
    const inbox = async () => (await guest.inject({ method: "GET", url: "/inbox" })).json();

    const first = start("src/server.ts", env);
    await eventually(() => expect(first.output()).toContain(`listening at ${api}`));
    const booked = await fetch(`${api}/bookings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reservationId: "R123", guest: "ana@example.com" }),
    });
    expect(booked.status).toBe(202);
    await first.kill();
    expect(await inbox()).toEqual([]);

    // All the second process has is the file.
    start("src/server.ts", env);
    await guest.inject({ method: "POST", url: "/admin/mode", payload: { mode: "online" } });

    await eventually(async () => expect(await inbox()).toHaveLength(1));
    const [message] = await inbox();
    await eventually(async () => {
      const response = await fetch(`${api}/deliveries/${message.messageId}`);
      expect(await response.json()).toMatchObject({ reservationId: "R123", status: "delivered" });
    });
    expect(await inbox()).toEqual([message]);
    expect(first.output()).not.toContain("default dev webhook secret");
  });
});
