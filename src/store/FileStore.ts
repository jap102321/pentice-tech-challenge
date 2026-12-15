import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { BookingRecord, BookingStore } from "./BookingStore";
import { createMemoryStore } from "./MemoryStore";

// The memory store plus a JSON file. The file is read once at startup and
// written again after every change, so a new process continues where the old
// one stopped. Reads are served from memory.
// ponytail: one full-file write per change. Use an append-only log, or group
// the writes, if the volume grows.
export async function createFileStore(path: string): Promise<BookingStore> {
  await mkdir(dirname(path), { recursive: true });
  return createMemoryStore({ records: await load(path), persist: (records) => save(path, records) });
}

async function load(path: string): Promise<BookingRecord[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // first run
    throw error;
  }
  let records: unknown;
  try {
    records = JSON.parse(text);
  } catch (cause) {
    // Stop here. Starting with an empty store would hide the lost bookings.
    throw new Error(`The store file ${path} is not valid JSON`, { cause });
  }
  const problem = findProblem(records);
  if (problem) throw new Error(`The store file ${path} is not valid: ${problem}`);
  return records as BookingRecord[];
}

// Checks the three fields the store finds its records by. With one missing or
// repeated, a booking would be lost without a sign.
function findProblem(records: unknown): string | undefined {
  if (!Array.isArray(records)) return "it must hold an array of records";
  const seen = new Set<string>();
  for (const [index, record] of records.entries()) {
    const keys = {
      "booking.code": record?.booking?.code,
      "booking.reservationId": record?.booking?.reservationId,
      "delivery.messageId": record?.delivery?.messageId,
    };
    for (const [name, value] of Object.entries(keys)) {
      if (typeof value !== "string") return `record ${index} has no ${name}`;
      if (seen.has(`${name} ${value}`)) return `record ${index} has the same ${name} as an earlier one`;
      seen.add(`${name} ${value}`);
    }
  }
}

// Write everything to a temp file, then rename it over the real file. The
// rename is atomic, so a crash leaves the old file or the new one, never half
// of one. flush makes sure the data is on disk before the rename.
async function save(path: string, records: BookingRecord[]) {
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(records, null, 2), { flush: true });
  await rename(temp, path);
}
