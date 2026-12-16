import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { toContact } from "../domain/contact";
import type { BookingRecord, BookingStore } from "./BookingStore";
import { createMemoryStore } from "./MemoryStore";

// The memory store plus a JSON file, read once at startup and written after every change.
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
    // Starting with an empty store would hide the lost bookings.
    throw new Error(`The store file ${path} is not valid JSON`, { cause });
  }
  const problem = findProblem(records);
  if (problem) throw new Error(`The store file ${path} is not valid: ${problem}`);
  return (records as BookingRecord[]).map(upgrade);
}

// In older files the guest is a string and the delivery has no contact fields. Newer records come out the same.
function upgrade({ booking, delivery }: BookingRecord): BookingRecord {
  // Not parseContact: an old address that fails today's checks is kept, so one bad contact can't stop the server.
  const guest = toContact(booking.guest);
  const defaults = { contact: guest, contactVersion: 1, attemptsAtContactChange: 0 };
  return { booking: { ...booking, guest }, delivery: { ...defaults, ...delivery } };
}

// Checks the guest, and the fields the store finds records by. One missing or repeated would silently lose a booking.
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
    const { guest } = record.booking;
    if (typeof guest !== "string" && typeof guest?.address !== "string") return `record ${index} has no booking.guest`;
  }
}

// Flush, then rename: a crash leaves the old file or the new one, never half of one.
async function save(path: string, records: BookingRecord[]) {
  const temp = `${path}.tmp`;
  // Limit: writes everything on every change. Use an append-only log if the volume grows.
  await writeFile(temp, JSON.stringify(records, null, 2), { flush: true });
  await rename(temp, path);
}
