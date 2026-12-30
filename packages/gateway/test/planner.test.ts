/**
 * REQ planning units (plan 218, C1b, C1c): packing boundaries, limits precedence and parsing,
 * budgets, the subscription-limit message match, compaction order, configuration.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, makeConfig } from "../src/config.ts";
import { fetchRelayLimits } from "../src/relay/nip11.ts";
import {
  BUILTIN_LIMITS,
  budget,
  distinctPubkeys,
  isSubscriptionLimitMessage,
  type PackOptions,
  type PlanEntry,
  pack,
  parseNip11Limits,
  place,
  reqBytes,
  resolveLimits,
  victimOrder,
  wireFilters,
  wireUnits,
} from "../src/relay/planner.ts";

const pk = (i: number) => i.toString(16).padStart(64, "0");
const entry = (i: number, since = 1000, kinds: number[] = [1, 7], pubkey = pk(i)) =>
  ({ ref: i, pubkey, kinds, since }) satisfies PlanEntry<number>;
const opts = (over: Partial<PackOptions> = {}): PackOptions => ({
  maxPubkeysPerFilter: 100,
  maxFilters: 10,
  maxMessageLength: 65536,
  idFor: (i) => `ra:${i + 1}`,
  ...over,
});
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from);

describe("pack (C1b)", () => {
  it("entries with the same kinds share one filter with the smallest since", () => {
    const wires = pack([entry(1, 1500), entry(2, 1200), entry(3, 1300)], opts());
    expect(wires).toHaveLength(1);
    expect(wireFilters(wires[0] as never)).toEqual([
      { kinds: [1, 7], "#p": [pk(2), pk(3), pk(1)], since: 1200 },
    ]);
    // Only kinds, #p and since go on the wire.
    for (const f of wireFilters(wires[0] as never)) {
      expect(Object.keys(f).sort()).toEqual(["#p", "kinds", "since"]);
    }
  });

  it("different kinds sets get separate filters (no kinds union)", () => {
    const wires = pack([entry(1, 1000, [1, 7]), entry(2, 1000, [1059, 4])], opts());
    expect(wires).toHaveLength(1);
    expect(wires[0]?.filters.map((f) => f.kinds)).toEqual(
      [
        [1059, 4],
        [1, 7],
      ].sort(),
    );
    expect(wires[0]?.filters.map((f) => f.entries)).toHaveLength(2);
  });

  it("one pubkey with several entries appears once in #p", () => {
    const wires = pack([entry(1, 1000), entry(2, 1100, [1, 7], pk(1))], opts());
    expect(wires[0]?.filters).toEqual([
      { kinds: [1, 7], pubkeys: [pk(1)], since: 1000, entries: [1, 2] },
    ]);
  });

  it("splits at maxPubkeysPerFilter: ceil(n/P) filters", () => {
    for (const [n, p] of [
      [10, 3],
      [9, 3],
      [1, 1],
      [7, 1],
    ] as const) {
      const wires = pack(
        range(n).map((i) => entry(i)),
        opts({ maxPubkeysPerFilter: p }),
      );
      const filters = wires.flatMap((w) => w.filters);
      expect(filters).toHaveLength(Math.ceil(n / p));
      expect(filters.every((f) => f.pubkeys.length <= p)).toBe(true);
    }
  });

  it("max_filters: exactly at the limit fits one wire, one over needs a second", () => {
    const at = pack(
      range(4).map((i) => entry(i)),
      opts({ maxPubkeysPerFilter: 1, maxFilters: 4 }),
    );
    expect(at.map((w) => w.filters.length)).toEqual([4]);
    const over = pack(
      range(5).map((i) => entry(i)),
      opts({ maxPubkeysPerFilter: 1, maxFilters: 4 }),
    );
    expect(over.map((w) => w.filters.length)).toEqual([4, 1]);
  });

  it("max_message_length: exactly at the limit fits, one byte less splits", () => {
    const entries = range(5).map((i) => entry(i));
    const one = pack(entries, opts());
    expect(one).toHaveLength(1);
    const size = reqBytes("ra:1", wireFilters(one[0] as never));
    expect(size).toBe(
      Buffer.byteLength(JSON.stringify(["REQ", "ra:1", ...wireFilters(one[0] as never)])),
    );
    expect(pack(entries, opts({ maxMessageLength: size }))).toHaveLength(1);
    const split = pack(entries, opts({ maxMessageLength: size - 1 }));
    expect(split).toHaveLength(2);
    for (const w of split) {
      expect(reqBytes(w.id, wireFilters(w))).toBeLessThanOrEqual(size - 1);
    }
  });

  it("measures the size with the real wire id", () => {
    const entries = range(5).map((i) => entry(i));
    const size = reqBytes("ra:1", wireFilters(pack(entries, opts())[0] as never));
    // A longer id makes the same content one wire too many.
    const longer = pack(entries, opts({ maxMessageLength: size, idFor: (i) => `ra:${i + 10}` }));
    expect(longer).toHaveLength(2);
    expect(longer.map((w) => w.id)).toEqual(["ra:10", "ra:11"]);
  });

  it("sorts by since, then pubkey, so neighbours in time share a filter", () => {
    const entries = [entry(1, 500), entry(2, 5000), entry(3, 510), entry(4, 5100)];
    const wires = pack(entries, opts({ maxPubkeysPerFilter: 2 }));
    expect(wires[0]?.filters.map((f) => [f.since, f.entries])).toEqual([
      [500, [1, 3]],
      [5000, [2, 4]],
    ]);
    const tie = pack([entry(9, 100), entry(3, 100)], opts());
    expect(tie[0]?.filters[0]?.pubkeys).toEqual([pk(3), pk(9)]);
  });

  it("a learned per-wire unit cap packs halves apart", () => {
    const wires = pack(
      range(6).map((i) => entry(i)),
      opts({ maxUnitsPerWire: 3 }),
    );
    expect(wires.map((w) => distinctPubkeys(w.filters))).toEqual([3, 3]);
  });

  it("units: one pubkey with two kinds sets is two units, with one kinds set one (S3)", () => {
    const one = pk(1);
    const two = [entry(1, 1000, [1, 7], one), entry(2, 1000, [1059, 4], one)];
    const merged = pack(two, opts());
    expect(merged).toHaveLength(1);
    expect(distinctPubkeys(merged[0]?.filters ?? [])).toBe(1);
    expect(wireUnits(merged[0]?.filters ?? [])).toBe(2);
    // A cap of one unit per wire splits them apart.
    expect(pack(two, opts({ maxUnitsPerWire: 1 }))).toHaveLength(2);
    // Same kinds: one #p value, one unit, nothing to split.
    const same = [entry(1, 1000, [1, 7], one), entry(2, 2000, [1, 7], one)];
    expect(wireUnits(pack(same, opts())[0]?.filters ?? [])).toBe(1);
    expect(pack(same, opts({ maxUnitsPerWire: 1 }))).toHaveLength(1);
  });
});

describe("placement and compaction choice (C1b)", () => {
  const packFn = (es: readonly PlanEntry<number>[]) =>
    pack(es, opts({ maxPubkeysPerFilter: 1, maxFilters: 1 }));

  it("places priority entries first, then the longest arrival-order prefix that fits", () => {
    const priority = [entry(1), entry(2)];
    const rest = [entry(3), entry(4), entry(5)];
    const r = place(priority, rest, 4, packFn);
    expect(r.placed).toBe(2);
    expect(r.wires).toHaveLength(4);
    expect(r.wires.flatMap((w) => w.filters.flatMap((f) => f.entries)).sort()).toEqual([
      1, 2, 3, 4,
    ]);
    // The budget is never exceeded.
    for (const slots of [0, 1, 2, 3, 5, 9]) {
      const p = place(priority, rest, slots, packFn);
      expect(p.wires.length).toBeLessThanOrEqual(slots);
    }
    expect(place(priority, rest, 1, packFn).placed).toBe(-1);
  });

  it("skips an entry that does not fit instead of stopping there (B1)", () => {
    // One filter per wire: A's wire has room for Z (same kinds) but not for Y (other kinds).
    const fn = (es: readonly PlanEntry<number>[]) => pack(es, opts({ maxFilters: 1 }));
    const a = entry(1, 1000, [1, 1111]);
    const y = entry(2, 1000, [7]);
    const z = entry(3, 1000, [1, 1111]);
    const r = place([a], [y, z], 1, fn);
    expect(r.placed).toBe(1);
    expect(r.entries.map((e) => e.ref)).toEqual([3]);
    expect(r.wires).toHaveLength(1);
    expect(r.wires[0]?.filters[0]?.entries.sort()).toEqual([1, 3]);
    // Past a kinds set that no longer fits, its later new pubkeys are skipped, but one that is
    // already placed with it still shares its #p value.
    const fn2 = (es: readonly PlanEntry<number>[]) =>
      pack(es, opts({ maxFilters: 1, maxPubkeysPerFilter: 1 }));
    const p = place(
      [],
      [entry(1, 1000, [7]), entry(2, 1000, [7]), entry(3, 1000, [7], pk(1))],
      1,
      fn2,
    );
    expect(p.entries.map((e) => e.ref)).toEqual([1, 3]);
  });

  it("orders victims: fewest live, then most dead, then oldest", () => {
    const w = [
      { name: "a", live: 3, dead: 0, seq: 1 },
      { name: "b", live: 1, dead: 0, seq: 5 },
      { name: "c", live: 1, dead: 2, seq: 9 },
      { name: "d", live: 1, dead: 2, seq: 7 },
    ];
    expect(victimOrder(w).map((x) => x.name)).toEqual(["d", "c", "b", "a"]);
  });
});

describe("limits (C1c)", () => {
  it("precedence per field: override > NIP-11 > * > built-in", () => {
    expect(resolveLimits({})).toEqual(BUILTIN_LIMITS);
    expect(
      resolveLimits({
        override: { max_subscriptions: 7 },
        nip11: { max_subscriptions: 50, max_filters: 3 },
        fallback: { max_subscriptions: 9, max_filters: 4, max_message_length: 4096 },
      }),
    ).toEqual({
      maxSubscriptions: 7,
      maxFilters: 3,
      truncationCap: BUILTIN_LIMITS.truncationCap,
      maxMessageLength: 4096,
    });
  });

  it("truncation cap: the smaller of max_limit and default_limit", () => {
    expect(resolveLimits({ nip11: { max_limit: 500 } }).truncationCap).toBe(500);
    expect(resolveLimits({ nip11: { max_limit: 500, default_limit: 300 } }).truncationCap).toBe(
      300,
    );
    expect(resolveLimits({ fallback: { default_limit: 3 } }).truncationCap).toBe(3);
    expect(
      resolveLimits({ override: { max_limit: 50 }, nip11: { default_limit: 80 } }).truncationCap,
    ).toBe(50);
  });

  it("parses NIP-11 limitation: positive safe integers, clamped; junk ignored", () => {
    expect(parseNip11Limits(null)).toEqual({});
    expect(parseNip11Limits({ limitation: [] })).toEqual({});
    expect(parseNip11Limits({ limitation: "x" })).toEqual({});
    expect(
      parseNip11Limits({
        limitation: {
          max_subscriptions: 5000,
          max_filters: 0,
          max_limit: -1,
          default_limit: 1.5,
          max_message_length: 10,
          auth_required: true,
        },
      }),
    ).toEqual({ max_subscriptions: 1000, max_message_length: 1024 });
    expect(
      parseNip11Limits({ limitation: { max_subscriptions: "5", max_filters: 2 ** 60 } }),
    ).toEqual({});
    expect(
      parseNip11Limits({ limitation: { max_subscriptions: 50, max_limit: 500, max_filters: 10 } }),
    ).toEqual({ max_subscriptions: 50, max_limit: 500, max_filters: 10 });
  });

  it("budget reserves the probe, and the lookups and the lists on the anonymous connection", () => {
    expect(budget(20, "priv", 4)).toEqual({ wires: 19, lookups: 0, lists: 0 });
    expect(budget(20, "anon", 4)).toEqual({ wires: 14, lookups: 4, lists: 1 });
    // A low limit: fewer lookups than configured.
    expect(budget(5, "anon", 4)).toEqual({ wires: 1, lookups: 2, lists: 1 });
    expect(budget(4, "anon", 4)).toEqual({ wires: 1, lookups: 1, lists: 1 });
    // Never below one wire or one lookup; then no lists.
    expect(budget(3, "anon", 4)).toEqual({ wires: 1, lookups: 1, lists: 0 });
    expect(budget(2, "anon", 4)).toEqual({ wires: 1, lookups: 1, lists: 0 });
    expect(budget(1, "priv", 4)).toEqual({ wires: 1, lookups: 0, lists: 0 });
  });

  it("matches subscription-limit refusals narrowly", () => {
    for (const t of [
      "too many concurrent REQs",
      "error: too many subscriptions",
      "blocked: too many subs",
      "restricted: maximum number of subscriptions reached",
      "error: max subscriptions",
    ]) {
      expect(isSubscriptionLimitMessage(t)).toBe(true);
    }
    for (const t of [
      "rate-limited: too many requests",
      "error: too many filters",
      "auth-required: members only",
      "",
    ]) {
      expect(isSubscriptionLimitMessage(t)).toBe(false);
    }
  });
});

const vapid = await generateVapidKeys();

describe("configuration (C1c)", () => {
  const RELAY = "wss://relay.example.com/";
  const base = {
    origin: "https://push.example.com",
    secretKey: TEST_SECRET_KEYS.gateway,
    vapid: { ...vapid, subject: "mailto:admin@example.com" },
    attachedRelays: [RELAY],
  };
  const env = {
    GATEWAY_ORIGIN: "https://push.example.com",
    GATEWAY_SECRET_KEY: Buffer.from(TEST_SECRET_KEYS.gateway).toString("hex"),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:admin@example.com",
    ATTACHED_RELAYS: RELAY,
    LOG_SALT: "x".repeat(32),
  };

  it("defaults, and the environment variables", () => {
    expect(loadConfig(env).reqPlanning).toEqual({
      batchWindowMs: 250,
      maxPubkeysPerFilter: 100,
      maxConcurrentLookups: 4,
      nip11: true,
      relayInfoTimeoutMs: 5000,
      limits: {},
    });
    const c = loadConfig({
      ...env,
      REQ_BATCH_WINDOW_MS: "0",
      REQ_MAX_PUBKEYS_PER_FILTER: "20",
      ANON_LOOKUP_CONCURRENCY: "2",
      RELAY_NIP11: "0",
      RELAY_LIMITS: JSON.stringify({
        "*": { max_subscriptions: 10 },
        "WSS://Relay.Example.com": { max_limit: 500, default_limit: 300 },
      }),
    }).reqPlanning;
    expect(c).toMatchObject({
      batchWindowMs: 0,
      maxPubkeysPerFilter: 20,
      maxConcurrentLookups: 2,
      nip11: false,
      limits: { "*": { max_subscriptions: 10 }, [RELAY]: { max_limit: 500, default_limit: 300 } },
    });
  });

  it("rejects invalid RELAY_LIMITS and planning values", () => {
    const bad = (limits: Record<string, unknown>) => () =>
      makeConfig({ ...base, reqPlanning: { limits } });
    expect(bad({ "wss://other.example.com": { max_filters: 2 } })).toThrow(/ATTACHED_RELAYS/);
    expect(bad({ "*": { max_filter: 2 } })).toThrow(/unknown field max_filter/);
    expect(bad({ "*": { max_filters: 0 } })).toThrow(/max_filters/);
    expect(bad({ "*": { max_subscriptions: -3 } })).toThrow(/max_subscriptions/);
    expect(bad({ "*": { max_limit: 1.5 } })).toThrow(/max_limit/);
    expect(bad({ "*": { max_message_length: 100 } })).toThrow(/max_message_length/);
    expect(bad({ "*": 5 })).toThrow(/must be an object/);
    expect(bad({ [RELAY]: {}, "wss://relay.example.com": {} })).toThrow(/twice/);
    expect(() => loadConfig({ ...env, RELAY_LIMITS: "[]" })).toThrow(/JSON object/);
    expect(() => loadConfig({ ...env, RELAY_NIP11: "yes" })).toThrow(/RELAY_NIP11/);
    expect(() => loadConfig({ ...env, REQ_MAX_PUBKEYS_PER_FILTER: "0" })).toThrow(
      /REQ_MAX_PUBKEYS_PER_FILTER/,
    );
    expect(() => loadConfig({ ...env, ANON_LOOKUP_CONCURRENCY: "0" })).toThrow(
      /ANON_LOOKUP_CONCURRENCY/,
    );
    expect(() => makeConfig({ ...base, reqPlanning: { batchWindowMs: -1 } })).toThrow(
      /REQ_BATCH_WINDOW_MS/,
    );
  });
});

describe("NIP-11 fetch (C1c)", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });
  const serve = async (handler: Parameters<typeof createServer>[1]) => {
    server = createServer(handler);
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    return (server.address() as AddressInfo).port;
  };

  it("asks for application/nostr+json at the canonical path and parses the limitation", async () => {
    const seen: {
      accept: string | undefined;
      url: string | undefined;
      host: string | undefined;
    }[] = [];
    const port = await serve((req, res) => {
      seen.push({ accept: req.headers.accept, url: req.url, host: req.headers.host });
      res.setHeader("Content-Type", "application/nostr+json");
      res.end(JSON.stringify({ limitation: { max_subscriptions: 5, max_filters: 2 } }));
    });
    const limits = await fetchRelayLimits({
      url: `ws://127.0.0.1:${port}/path?x=1`,
      allowPrivate: true,
      timeoutMs: 2000,
    });
    expect(limits).toEqual({ max_subscriptions: 5, max_filters: 2 });
    expect(seen).toEqual([
      { accept: "application/nostr+json", url: "/path?x=1", host: `127.0.0.1:${port}` },
    ]);
  });

  it("with a dial URL: dials it, keeps the canonical Host, path and query", async () => {
    const seen: { url: string | undefined; host: string | undefined }[] = [];
    const port = await serve((req, res) => {
      seen.push({ url: req.url, host: req.headers.host });
      res.end(JSON.stringify({ limitation: { max_subscriptions: 9 } }));
    });
    const limits = await fetchRelayLimits({
      url: "wss://relay.example.com/service?mode=public",
      allowPrivate: false,
      dialUrl: `ws://127.0.0.1:${port}`,
      timeoutMs: 2000,
    });
    expect(limits).toEqual({ max_subscriptions: 9 });
    expect(seen).toEqual([{ url: "/service?mode=public", host: "relay.example.com" }]);
  });

  it("fails on private addresses without the operator exception, redirects, size and time", async () => {
    let mode = "redirect";
    const port = await serve((_req, res) => {
      if (mode === "redirect") {
        res.statusCode = 301;
        res.setHeader("Location", "http://example.com/");
        res.end();
      } else if (mode === "large") {
        res.end(JSON.stringify({ limitation: {}, pad: "x".repeat(70 * 1024) }));
      } else if (mode === "junk") {
        res.end("not json");
      }
      // "hang": never answers
    });
    const url = `ws://127.0.0.1:${port}/`;
    await expect(fetchRelayLimits({ url, allowPrivate: false, timeoutMs: 2000 })).rejects.toThrow();
    await expect(fetchRelayLimits({ url, allowPrivate: true, timeoutMs: 2000 })).rejects.toThrow(
      /status 301/,
    );
    mode = "large";
    await expect(fetchRelayLimits({ url, allowPrivate: true, timeoutMs: 2000 })).rejects.toThrow();
    mode = "junk";
    await expect(fetchRelayLimits({ url, allowPrivate: true, timeoutMs: 2000 })).rejects.toThrow();
    mode = "hang";
    const t = Date.now();
    await expect(fetchRelayLimits({ url, allowPrivate: true, timeoutMs: 300 })).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(2000);
    server?.closeAllConnections();
  });
});
