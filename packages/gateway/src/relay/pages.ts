/**
 * Asking on after an answer that a relay cut at its cap (GUIDE §1.13, pure). A relay returns the
 * newest events of a filter and says nothing about those it leaves out. The same filters with
 * `until` at the oldest event of the last answer bring the next ones.
 */
import type { NostrEvent } from "@nostr-push/protocol";

/** Answers asked for beyond the first. More is split, or told as a `gap`. */
export const MAX_PAGES = 5;
/** Bytes that `until` and the longer id add to a filter: room for them is left in every REQ. */
export const PAGE_BYTES = 24;

interface AskedFilter {
  kinds: readonly number[];
  pubkeys: ReadonlySet<string>;
  since: number;
}

/** What one answer held before its `EOSE`, for each filter and in all. */
export interface Tally {
  counts: number[];
  oldest: (number | undefined)[];
  total: number;
}

export const newTally = (filters: number): Tally => ({
  counts: new Array(filters).fill(0),
  oldest: new Array(filters).fill(undefined),
  total: 0,
});

/**
 * Counts an event for every filter it matches. One newer than the `until` it was asked with counts
 * too: that is how a relay shows that it does not know `until`.
 */
export const count = (
  t: Tally,
  filters: readonly AskedFilter[],
  event: NostrEvent,
  tagged: ReadonlySet<string | undefined>,
): void => {
  let any = false;
  filters.forEach((f, i) => {
    if (f.kinds.includes(event.kind) && event.created_at >= f.since) {
      for (const p of tagged) {
        if (p !== undefined && f.pubkeys.has(p)) {
          t.counts[i] = (t.counts[i] ?? 0) + 1;
          t.oldest[i] = Math.min(t.oldest[i] ?? event.created_at, event.created_at);
          any = true;
          break;
        }
      }
    }
  });
  if (any) {
    t.total++;
  }
};

/** Whether the relay may have left older events out: caps hold for a filter, or for all of a REQ. */
export const isCut = (t: Tally, cap: number): boolean =>
  t.total >= cap || t.counts.some((n) => n >= cap);

/**
 * The next `until` of each filter, the second of the oldest event included, because the cut may lie
 * in the middle of it. A filter without results has none yet. `undefined`: the answer went no
 * further back than the last one, so another would not either.
 */
export const further = (
  until: readonly (number | undefined)[],
  t: Tally,
): (number | undefined)[] | undefined => {
  let moved = false;
  const next = t.oldest.map((oldest, i) => {
    const last = until[i];
    if (oldest !== undefined && (last === undefined || oldest < last)) {
      moved = true;
      return oldest;
    }
    return last;
  });
  return moved ? next : undefined;
};
