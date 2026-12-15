import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

// A store file path in a fresh temp folder. The folder is removed when the current test ends.
export async function tempStoreFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bookings-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return join(dir, "bookings.json");
}
