import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

describe("config", () => {
  it("accepts the defaults and good values", () => {
    expect(loadConfig({})).toMatchObject({ port: 3000, workerIntervalMs: 500, webhookSecret: "dev-only-secret" });
    expect(loadConfig({ PORT: "8080", BACKOFF_BASE_MS: "50", BACKOFF_CAP_MS: "50" })).toMatchObject({
      port: 8080,
      backoffBaseMs: 50,
      backoffCapMs: 50,
    });
  });

  it.each([
    ["PORT", "0"],
    ["PORT", "70000"],
    ["PORT", "3000a"],
    ["PORT", ""],
    ["RATE_LIMIT_MAX", "0"],
    ["WORKER_INTERVAL_MS", "0"],
    ["WORKER_INTERVAL_MS", "3000000000"], // too long for a timer, it would fire at once
    ["ACK_TIMEOUT_MS", "0"],
    ["BACKOFF_BASE_MS", "0"],
    ["BACKOFF_BASE_MS", "1.5"],
    ["BACKOFF_CAP_MS", "999"], // below the default base
    ["WEBHOOK_SECRET", ""],
    ["WEBHOOK_SECRET", " "],
    ["STORE", "redis"],
  ])("refuses %s=%j and names the variable", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it("has one URL per channel", () => {
    expect(loadConfig({})).toMatchObject({
      guestSmsUrl: "http://localhost:4000/sms",
      guestEmailUrl: "http://localhost:4000/email",
    });
    expect(loadConfig({ GUEST_SMS_URL: "http://a/1", GUEST_EMAIL_URL: "http://b/2" })).toMatchObject({
      guestSmsUrl: "http://a/1",
      guestEmailUrl: "http://b/2",
    });
  });

  it("refuses a backoff base above the default cap", () => {
    expect(() => loadConfig({ BACKOFF_BASE_MS: "70000" })).toThrow("BACKOFF_CAP_MS");
  });
});
