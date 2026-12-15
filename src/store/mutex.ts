export type Exclusive = <T>(task: () => Promise<T>) => Promise<T>;

// Runs tasks one at a time, in order. A task that fails does not block the next one.
export function createMutex(): Exclusive {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const result = tail.then(task);
    tail = result.catch(() => undefined);
    return result;
  };
}
