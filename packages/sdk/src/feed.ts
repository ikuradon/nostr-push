/**
 * A push source as an `AsyncIterable` (internal, shared by the fetchers). `start` gets `push`
 * and `end` and returns its clean-up, which runs once: on `end`, on abort or when the consumer
 * stops iterating. At most `max` values wait in the queue (newer ones are dropped).
 */
export const feed = <T>(
  signal: AbortSignal,
  start: (push: (v: T) => void, end: () => void) => (() => void) | undefined,
  max = 1000,
): AsyncIterable<T> => ({
  [Symbol.asyncIterator]: () => {
    const queue: T[] = [];
    let done = signal.aborted;
    let wake: (() => void) | undefined;
    let cleanup: (() => void) | undefined;
    const clean = () => {
      const c = cleanup;
      cleanup = undefined;
      try {
        c?.();
      } catch {
        // Best effort.
      }
    };
    const end = () => {
      done = true;
      signal.removeEventListener("abort", end);
      clean();
      wake?.();
    };
    if (!done) {
      signal.addEventListener("abort", end);
      try {
        cleanup = start((v) => {
          if (!done && queue.length < max) {
            queue.push(v);
            wake?.();
          }
        }, end);
      } catch {
        end();
      }
      if (done) {
        clean();
      }
    }
    return {
      next: async (): Promise<IteratorResult<T>> => {
        while (queue.length === 0 && !done) {
          await new Promise<void>((r) => {
            wake = r;
          });
          wake = undefined;
        }
        return queue.length > 0
          ? { done: false, value: queue.shift() as T }
          : { done: true, value: undefined };
      },
      return: async (): Promise<IteratorResult<T>> => {
        end();
        return { done: true, value: undefined };
      },
    };
  },
});
