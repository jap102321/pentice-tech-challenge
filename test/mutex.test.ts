import { expect, it } from "vitest";
import { createMutex } from "../src/store/mutex";

it("runs tasks one at a time, even when a task waits in the middle", async () => {
  const exclusive = createMutex();
  let counter = 0;
  // Read, wait, write. Without the mutex every task would read 0 and the result would be 1.
  const increment = () =>
    exclusive(async () => {
      const seen = counter;
      await new Promise((resolve) => setImmediate(resolve));
      counter = seen + 1;
    });

  await Promise.all(Array.from({ length: 20 }, increment));

  expect(counter).toBe(20);
});

it("keeps working after a task fails", async () => {
  const exclusive = createMutex();

  await expect(exclusive(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  await expect(exclusive(async () => "ok")).resolves.toBe("ok");
});
