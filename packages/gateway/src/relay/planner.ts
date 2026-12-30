/**
 * REQ planning (pure): relay limits, packing of per-subscription REQs into fewer wire REQs,
 * and the choice of wires to retire when the relay's subscription budget is short.
 *
 * The model follows rx-nostr (penpenpng/rx-nostr, MIT): its ReqPacket operators `batch()`
 * (fold the REQ packets buffered in a time window into one) and `chunk()` (split one that is
 * too large for the relay, e.g. NIP-11 `max_filters`); see
 * https://penpenpng.github.io/rx-nostr/ja/v3/req-packet-operators.html. No code is copied.
 *
 * Here a logical REQ is one subscription's REQ for one filter group on one connection
 * (`{"kinds": K, "#p": [pubkey], "since": S}`). Logical REQs with the same kinds share a
 * filter (`#p` merged, the smallest `since`); filters are packed into wire REQs under the
 * relay's limits. Filters never carry anything but `kinds`, `#p` and `since`.
 */

/** NIP-11 `limitation` fields the planner uses. */
export const LIMIT_FIELDS = [
  "max_subscriptions",
  "max_filters",
  "max_limit",
  "default_limit",
  "max_message_length",
] as const;
export type LimitField = (typeof LIMIT_FIELDS)[number];
export type LimitValues = Partial<Record<LimitField, number>>;

/** Accepted range per field; values outside are clamped (NIP-11) or refused (operator). */
export const LIMIT_RANGES: Record<LimitField, readonly [number, number]> = {
  max_subscriptions: [1, 1000],
  max_filters: [1, 1000],
  max_limit: [1, 100000],
  default_limit: [1, 100000],
  max_message_length: [1024, 16 * 1024 * 1024],
};

/** What the planner works with, per relay. */
export interface EffectiveLimits {
  maxSubscriptions: number;
  maxFilters: number;
  /** Results per filter (or per REQ) at which a relay may have truncated its answer. */
  truncationCap: number;
  maxMessageLength: number;
}

/**
 * Built-in limits for a relay that declares nothing. Conservative: a relay that silently caps
 * results lower than assumed loses events, while a too-low value only costs extra splits.
 */
export const BUILTIN_LIMITS: EffectiveLimits = {
  maxSubscriptions: 20,
  maxFilters: 10,
  truncationCap: 100,
  maxMessageLength: 65536,
};

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));

/**
 * The planner's fields from a NIP-11 document's `limitation`: positive safe integers, clamped
 * to `LIMIT_RANGES`; anything else is ignored.
 */
export const parseNip11Limits = (doc: unknown): LimitValues => {
  const out: LimitValues = {};
  const lim =
    typeof doc === "object" && doc !== null
      ? (doc as { limitation?: unknown }).limitation
      : undefined;
  if (typeof lim !== "object" || lim === null || Array.isArray(lim)) {
    return out;
  }
  for (const f of LIMIT_FIELDS) {
    const v = (lim as Record<string, unknown>)[f];
    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) {
      out[f] = clamp(v, LIMIT_RANGES[f]);
    }
  }
  return out;
};

/**
 * Effective limits, per field: operator override for the relay, then the relay's NIP-11
 * `limitation`, then the operator fallback (`*`), then the built-in default. The truncation
 * cap is the smaller of `max_limit` and `default_limit` (the cap for a filter without
 * `limit`, which is what the gateway sends), each resolved that way.
 */
export const resolveLimits = (
  sources: { override?: LimitValues; nip11?: LimitValues; fallback?: LimitValues },
  builtin: EffectiveLimits = BUILTIN_LIMITS,
): EffectiveLimits => {
  const pick = (f: LimitField): number | undefined =>
    sources.override?.[f] ?? sources.nip11?.[f] ?? sources.fallback?.[f];
  const caps = [pick("max_limit"), pick("default_limit")].filter(
    (v): v is number => v !== undefined,
  );
  return {
    maxSubscriptions: pick("max_subscriptions") ?? builtin.maxSubscriptions,
    maxFilters: pick("max_filters") ?? builtin.maxFilters,
    truncationCap: caps.length > 0 ? Math.min(...caps) : builtin.truncationCap,
    maxMessageLength: pick("max_message_length") ?? builtin.maxMessageLength,
  };
};

/**
 * Subscription budget of one connection: on the anonymous one `lists`, the question for the
 * users' own lists (none where there is hardly room for the rest), and `lookups` concurrent
 * anonymous-read lookups; and `wires` wire REQs, after reserving these slots and one for the
 * liveness probe. Never below one wire.
 */
export const budget = (
  maxSubscriptions: number,
  conn: "anon" | "priv",
  maxConcurrentLookups: number,
): { wires: number; lookups: number; lists: number } => {
  const lists = conn === "anon" && maxSubscriptions >= 4 ? 1 : 0;
  const lookups =
    conn === "anon" ? Math.min(maxConcurrentLookups, Math.max(1, maxSubscriptions - 2 - lists)) : 0;
  const reserve = 1 + lists + lookups;
  return { wires: Math.max(1, maxSubscriptions - reserve), lookups, lists };
};

/**
 * A relay's refusal of a REQ because of its subscription count (in `CLOSED` or `NOTICE`
 * text), matched narrowly: not `rate-limited: too many requests`, not "too many filters".
 */
const SUBSCRIPTION_LIMIT =
  /too many (concurrent )?(reqs|subscriptions|subs)\b|max(imum)? (number of )?(subscriptions|reqs)/i;

export const isSubscriptionLimitMessage = (text: string): boolean => SUBSCRIPTION_LIMIT.test(text);

/** One logical REQ to pack. */
export interface PlanEntry<T> {
  ref: T;
  pubkey: string;
  /** Entries with the same kinds (same order) share filters. */
  kinds: readonly number[];
  since: number;
}

export interface PackedFilter<T> {
  kinds: number[];
  pubkeys: string[];
  since: number;
  entries: T[];
}

export interface PackedWire<T> {
  id: string;
  filters: PackedFilter<T>[];
}

export interface PackOptions {
  maxPubkeysPerFilter: number;
  maxFilters: number;
  maxMessageLength: number;
  /**
   * Units per wire (a learned truncation cap), if any. A unit is one `#p` value of one kinds
   * set: what one subscription's own REQ asked for, so a wire of units apart can be split.
   */
  maxUnitsPerWire?: number | undefined;
  /** Bytes to leave free for each filter, for what a later question adds to it. */
  spareBytesPerFilter?: number;
  /** The wire id the i-th packed wire will be sent with (its length counts). */
  idFor: (i: number) => string;
}

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** Serialized size of `{"kinds":K,"#p":[...],"since":S}` with the given pubkeys. */
const filterBytes = (kinds: readonly number[], pubkeys: readonly string[], since: number) =>
  bytes(JSON.stringify({ kinds, "#p": pubkeys, since }));

export const kindsKey = (kinds: readonly number[]): string => kinds.join(",");

/** The wire REQ's filters as sent. */
export const wireFilters = <T>(w: PackedWire<T>): Record<string, unknown>[] =>
  w.filters.map((f) => ({ kinds: f.kinds, "#p": f.pubkeys, since: f.since }));

/** Serialized size in bytes of `["REQ", id, ...filters]`. */
export const reqBytes = (id: string, filters: readonly Record<string, unknown>[]): number =>
  bytes(JSON.stringify(["REQ", id, ...filters]));

/**
 * Greedy sequential packing (rx-nostr `batch()` then `chunk()`): entries are grouped by kinds
 * (different kinds sets never share a filter), sorted by `since` then pubkey within a group,
 * and packed in that order. A filter holds at most `maxPubkeysPerFilter` distinct pubkeys and
 * uses the smallest `since` of its entries; a wire holds at most `maxFilters` filters, at most
 * `maxUnitsPerWire` units (kinds, pubkey), and serializes to at most `maxMessageLength` bytes.
 * Entries of one pubkey with the same kinds share its `#p` value.
 */
export const pack = <T>(entries: readonly PlanEntry<T>[], o: PackOptions): PackedWire<T>[] => {
  const groups = new Map<string, PlanEntry<T>[]>();
  for (const e of entries) {
    const k = kindsKey(e.kinds);
    const g = groups.get(k);
    if (g) {
      g.push(e);
    } else {
      groups.set(k, [e]);
    }
  }
  const out: PackedWire<T>[] = [];
  let wire: PackedWire<T> | undefined;
  let size = 0;
  let wireUnits = new Set<string>();
  const newWire = () => {
    wire = { id: o.idFor(out.length), filters: [] };
    out.push(wire);
    // `["REQ",<id>]`
    size = bytes(JSON.stringify(["REQ", wire.id]));
    wireUnits = new Set();
    return wire;
  };
  const perWire = o.maxUnitsPerWire ?? Number.POSITIVE_INFINITY;
  const spare = o.spareBytesPerFilter ?? 0;
  for (const key of [...groups.keys()].sort()) {
    const group = (groups.get(key) as PlanEntry<T>[]).sort(
      (a, b) => a.since - b.since || (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0),
    );
    let filter: PackedFilter<T> | undefined;
    let filterSet = new Set<string>();
    for (const e of group) {
      const w = wire;
      const unit = `${key}|${e.pubkey}`;
      if (filter && w) {
        if (filterSet.has(e.pubkey)) {
          filter.entries.push(e.ref);
          continue;
        }
        const grow = bytes(JSON.stringify(e.pubkey)) + 1;
        if (
          filterSet.size < o.maxPubkeysPerFilter &&
          (wireUnits.has(unit) || wireUnits.size < perWire) &&
          size + grow <= o.maxMessageLength
        ) {
          filter.pubkeys.push(e.pubkey);
          filter.entries.push(e.ref);
          filterSet.add(e.pubkey);
          wireUnits.add(unit);
          size += grow;
          continue;
        }
      }
      // A new filter, in the current wire if it fits there.
      const fb = filterBytes(e.kinds, [e.pubkey], e.since) + 1 + spare;
      let target = wire;
      if (
        !target ||
        target.filters.length >= o.maxFilters ||
        (!wireUnits.has(unit) && wireUnits.size >= perWire) ||
        size + fb > o.maxMessageLength
      ) {
        target = newWire();
      }
      filter = { kinds: [...e.kinds], pubkeys: [e.pubkey], since: e.since, entries: [e.ref] };
      filterSet = new Set([e.pubkey]);
      target.filters.push(filter);
      wireUnits.add(unit);
      size += fb;
    }
  }
  return out;
};

/** Distinct pubkeys of a packed wire. */
export const distinctPubkeys = (filters: readonly { pubkeys: readonly string[] }[]): number =>
  new Set(filters.flatMap((f) => f.pubkeys)).size;

/**
 * Units of a wire: distinct (kinds, pubkey) pairs, i.e. the separate per-subscription REQs it
 * merges. Two subscriptions of one pubkey with different kinds are two units (they can be
 * split apart); with the same kinds they share one `#p` value and are one unit (apart, each
 * would ask the very same filter and be truncated alike).
 */
export const wireUnits = (
  filters: readonly { kinds: readonly number[]; pubkeys: readonly string[] }[],
): number =>
  new Set(filters.flatMap((f) => f.pubkeys.map((p) => `${kindsKey(f.kinds)}|${p}`))).size;

/** An open wire as seen by the compaction choice. */
export interface VictimCandidate {
  live: number;
  dead: number;
  /** Send order (smaller is older). */
  seq: number;
}

/** Compaction order: fewest live members first, then most dead entries, then oldest. */
export const victimOrder = <W extends VictimCandidate>(wires: readonly W[]): W[] =>
  [...wires].sort((a, b) => a.live - b.live || b.dead - a.dead || a.seq - b.seq);

/**
 * Places the priority entries and then as many of `rest` as fit in `slots` wires, in arrival
 * order: the longest prefix that fits (binary search), then, past an entry that does not fit,
 * the rest after it. An entry that does not fit is skipped, never a stop: entries of another
 * kinds set (or group) behind it may still fit. Once a new pubkey of one kinds set did not
 * fit, later entries of that set are skipped too unless their pubkey is already placed with it
 * (then they share its `#p` value). Returns the packing and the `rest` entries placed, or
 * `placed: -1` if the priority entries alone do not fit.
 */
export const place = <T>(
  priority: readonly PlanEntry<T>[],
  rest: readonly PlanEntry<T>[],
  slots: number,
  packFn: (entries: readonly PlanEntry<T>[]) => PackedWire<T>[],
): { wires: PackedWire<T>[]; placed: number; entries: PlanEntry<T>[] } => {
  let best = packFn(priority);
  if (best.length > slots) {
    return { wires: [], placed: -1, entries: [] };
  }
  const all = packFn([...priority, ...rest]);
  if (all.length <= slots) {
    return { wires: all, placed: rest.length, entries: [...rest] };
  }
  const unit = (e: PlanEntry<T>) => `${kindsKey(e.kinds)}|${e.pubkey}`;
  const accepted: PlanEntry<T>[] = [];
  const units = new Set(priority.map(unit));
  const failed = new Set<string>();
  let remaining = [...rest];
  while (remaining.length > 0) {
    let lo = 0;
    let hi = remaining.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const p = packFn([...priority, ...accepted, ...remaining.slice(0, mid)]);
      if (p.length <= slots) {
        lo = mid;
        best = p;
      } else {
        hi = mid - 1;
      }
    }
    // `best` is the packing of priority, accepted and the `lo` entries that fitted.
    for (const e of remaining.slice(0, lo)) {
      accepted.push(e);
      units.add(unit(e));
    }
    if (lo === remaining.length) {
      break;
    }
    failed.add(kindsKey((remaining[lo] as PlanEntry<T>).kinds));
    remaining = remaining
      .slice(lo + 1)
      .filter((e) => !failed.has(kindsKey(e.kinds)) || units.has(unit(e)));
  }
  return { wires: best, placed: accepted.length, entries: accepted };
};
