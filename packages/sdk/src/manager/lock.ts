/** One registration change at a time, across tabs (Web Locks) or in this page (FIFO fallback). */
import type { LocksLike } from "./types.ts";

export const LOCK_NAME = "nostr-push";

let tail: Promise<unknown> | undefined;

const fifo = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = (tail ?? Promise.resolve()).then(fn, fn);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};

/**
 * Runs `fn` under the origin-wide `nostr-push` lock. Not re-entrant: taking it again inside
 * `fn` waits forever (a nested call cannot be told from a concurrent one).
 */
export const withLock = <T>(locks: LocksLike | undefined, fn: () => Promise<T>): Promise<T> =>
  locks ? locks.request(LOCK_NAME, () => fn()) : fifo(fn);
