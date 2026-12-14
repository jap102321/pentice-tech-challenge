export type Exclusive = <T>(task: () => Promise<T>) => Promise<T>;

// Runs tasks one at a time, in the order they were queued. Each task waits for
// the one before it, so a "check, then write" inside a task can't be interleaved
// with another one. A task that fails does not block the next task.
export function createMutex(): Exclusive {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const result = tail.then(task);
    tail = result.catch(() => undefined);
    return result;
  };
}
