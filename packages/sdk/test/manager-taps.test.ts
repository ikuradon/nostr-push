/**
 * Manager tap pipeline (design §7) and approved relays (§6.2) on fake relays: what is fetched,
 * from where, what is accepted, and what reaches `onNotificationClick`.
 */

import { getEventListeners } from "node:events";
import { fillRelays, finalizeEvent, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { FakeGateway, FakeRelays, fakeSigner } from "@nostr-push/sdk/testing";
import { MESSAGE_CLICK } from "@nostr-push/sw/messages";
import { IndexedDbRecordStore, MemoryRecordStore, tapKey } from "@nostr-push/sw/store";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { safeSummary, TAP_FRAGMENT_PARAM } from "../src/index.ts";
import type {
  NostrPushOptions,
  NotificationClick,
  PushSettings,
  Verifier,
} from "../src/manager/index.ts";
import { nip65Key } from "../src/manager/relay-source.ts";
// The manager behind `push` (internals such as its gateway and abort signal).
import { createTestPushWithManager } from "../src/testing/test-push.ts";
import { verifyEvent } from "../src/verify.ts";

// listValues (tap pruning) uses the global IDBKeyRange.
(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

const ORIGIN = "https://push.example.com";
const ATT = "wss://attached.example/";
const FB = "wss://fallback.example/";
const READ = "wss://read.example/";
const WRITE = "wss://write.example/";
const EXTRA = "wss://extra.example/";
const R2 = "wss://second.example/";
const FOREIGN = "wss://foreign.example/";
const HINT = "wss://hint.example/";
const ME = TEST_PUBKEYS.recipient;
const PARENT = "ab".repeat(32);
const AT = 1_764_719_990;

const reply: NostrEvent = finalizeEvent(
  {
    kind: 1,
    created_at: AT,
    tags: [
      ["e", PARENT],
      ["p", ME],
    ],
    content: "hi",
  },
  TEST_SECRET_KEYS.author,
);
const relayList: NostrEvent = finalizeEvent(
  {
    kind: 10002,
    created_at: AT,
    tags: [
      ["r", READ],
      ["r", WRITE, "write"],
    ],
    content: "",
  },
  TEST_SECRET_KEYS.recipient,
);
const forgedSig = {
  ...reply,
  sig: finalizeEvent({ ...reply, content: "x" }, TEST_SECRET_KEYS.author).sig,
};
const forgedContent = { ...reply, content: "forged" };
const forgedId = { ...forgedContent, id: finalizeEvent(forgedContent, TEST_SECRET_KEYS.author).id };

const routing = (over: Record<string, unknown> = {}) => ({
  gateway: ORIGIN,
  sub: "sub-1",
  to: ME,
  type: "event",
  id: reply.id,
  kind: 1,
  category: "reply",
  relay: HINT,
  ...over,
});

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error("timed out");
    }
    await settle();
  }
};

interface World {
  t: ReturnType<typeof createTestPushWithManager>;
  net: FakeRelays;
  loc: { href: string };
  cleared: string[];
  clicks: NotificationClick[];
  syncs: string[];
  /** REQ filters sent to `relay`. */
  filters: (relay: string) => Record<string, unknown>[];
}

const world = (
  net: FakeRelays,
  o: {
    options?: NostrPushOptions;
    href?: string;
    handler?: boolean;
    fallback?: string[];
    /** Serves NIP-11 (default: the fake relays). */
    nip11?: typeof fetch;
    /** The gateway watches external relays (`extra`, `nip65_read` accepted). */
    external?: boolean;
    store?: MemoryRecordStore;
  } = {},
): World => {
  const gateway = new FakeGateway(ORIGIN, {
    attached_relays: [ATT],
    fallback_relays: o.fallback ?? [FB],
    ...(o.external ? { watches_external: true } : {}),
  });
  gateway.elsewhere = o.nip11 ?? net.fetch;
  const loc = { href: o.href ?? "https://app.example/home" };
  const cleared: string[] = [];
  const t = createTestPushWithManager({
    gateway,
    ...(o.store ? { store: o.store } : {}),
    signer: fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }),
    options: {
      tapTimeouts: { account: 300, relays: 1500, fetch: 1500 },
      ...o.options,
      platform: {
        webSocket: net.open,
        location: loc,
        history: {
          state: null,
          replaceState: (_d, _u, url) => {
            cleared.push(url);
            loc.href = url;
          },
        },
        ...o.options?.platform,
      },
    },
  });
  const clicks: NotificationClick[] = [];
  if (o.handler !== false) {
    t.push.onNotificationClick((c) => {
      clicks.push(c);
    });
  }
  const syncs: string[] = [];
  t.push.on("sync", (e) => syncs.push(e.account));
  return {
    t,
    net,
    loc,
    cleared,
    clicks,
    syncs,
    filters: (relay) => net.reqs(relay).map((r) => r[2] as Record<string, unknown>),
  };
};

const ready = async (w: World, enable = false): Promise<World> => {
  await w.t.push.start();
  await w.t.push.setAccount(ME);
  if (enable) {
    expect((await w.t.push.enable()).ok).toBe(true);
  }
  return w;
};

const warm = async (
  w: World,
  r: Record<string, unknown> = routing(),
): Promise<NotificationClick> => {
  const n = w.clicks.length;
  w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: r });
  await until(() => w.clicks.length > n);
  return w.clicks[n] as NotificationClick;
};

/** Relays with a NIP-65 list at the fallback relay and the event at the read relay. */
const standard = () =>
  new FakeRelays()
    .set(FB, { events: [relayList] })
    .set(READ, { events: [reply] })
    .set(WRITE, { events: [reply] })
    .set(FOREIGN, { events: [reply] })
    .set(HINT, { events: [reply] })
    .set(ATT, { events: [], nip11: { push_gateway: ORIGIN } });

describe("warm taps", () => {
  it("fetches only from approved relays and delivers the verified event and its target", async () => {
    const w = await ready(world(standard()));
    const click = await warm(w);
    expect(click).toMatchObject({
      source: "warm",
      account: ME,
      forActiveAccount: true,
      type: "event",
      category: "reply",
      verified: { event: reply, relay: READ },
      target: { id: reply.id, relation: "self" },
    });
    expect(click.failure).toBeUndefined();
    // Never the payload hint, never a foreign or write relay.
    for (const r of [HINT, FOREIGN, WRITE]) {
      expect(w.net.opened).not.toContain(r);
    }
    // The fallback relay only for the kind:10002 lookup.
    expect(w.filters(FB)).toEqual([{ kinds: [10002], authors: [ME], limit: 1 }]);
    expect(w.filters(READ)).toEqual([{ ids: [reply.id], limit: 1 }]);
    expect(w.syncs).toEqual([]);
    w.t.push.dispose();
  });

  it("does not take the stored tap (warm), and the SDK never navigates", async () => {
    const w = await ready(world(standard()));
    await w.t.store.setValue(tapKey("t".repeat(20)), { ...routing(), shownAt: 1 });
    const href = w.loc.href;
    await warm(w, routing({ tap: "t".repeat(20) }));
    expect(await w.t.store.getValue(tapKey("t".repeat(20)))).toBeDefined();
    expect(w.loc.href).toBe(href);
    expect(w.cleared).toEqual([]);
    w.t.push.dispose();
  });

  it.each([
    ["signature", forgedSig],
    ["content", forgedContent],
    ["id (re-hashed forgery)", forgedId],
  ])("a tampered event (%s) is never delivered: notFound + sync", async (_n, bad) => {
    const net = standard().set(READ, { events: [bad] });
    const w = await ready(world(net));
    const click = await warm(w);
    expect(click.verified).toBeUndefined();
    expect(click.failure).toBe("notFound");
    expect(w.syncs).toEqual([ME]);
    w.t.push.dispose();
  });

  it("bad then good: a forged copy on one approved relay does not hide the genuine one", async () => {
    const net = new FakeRelays()
      .set(READ, { events: [forgedSig] })
      .set(R2, { events: [reply], delayMs: 30 });
    const w = await ready(world(net, { options: { relays: [READ, R2] } }));
    const click = await warm(w);
    expect(click.verified).toEqual({ event: reply, relay: R2 });
    w.t.push.dispose();
  });

  it("duplicates: one click; the verifier runs for the fetch and the final check, not per copy", async () => {
    const ids: string[] = [];
    const verifier: Verifier = (e) => {
      ids.push(e.id);
      return verifyEvent(e);
    };
    const net = new FakeRelays().set(READ, { events: [reply, reply] }).set(R2, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ, R2], verifier } }));
    await warm(w);
    await settle(30);
    expect(w.clicks).toHaveLength(1);
    expect(ids.filter((id) => id === reply.id)).toHaveLength(2);
    w.t.push.dispose();
  });

  it("an event only on a foreign relay (or the payload hint) is never fetched: notFound + sync", async () => {
    const net = standard().set(READ, { events: [] });
    const w = await ready(world(net));
    expect((await warm(w)).failure).toBe("notFound");
    expect(w.net.opened).not.toContain(FOREIGN);
    expect(w.net.opened).not.toContain(HINT);
    expect(w.syncs).toEqual([ME]);
    w.t.push.dispose();
  });

  it("the fallback relay is lookup-only: an event there is not accepted", async () => {
    const net = standard()
      .set(READ, { events: [] })
      .set(FB, { events: [relayList, reply] });
    const w = await ready(world(net));
    expect((await warm(w)).failure).toBe("notFound");
    expect(w.filters(FB).every((f) => f.ids === undefined)).toBe(true);
    w.t.push.dispose();
  });

  it("app relays are authoritative, also when []: noRelays + sync, no socket opened", async () => {
    const w = await ready(world(standard(), { options: { relays: [] } }));
    const click = await warm(w);
    expect(click.failure).toBe("noRelays");
    expect(w.syncs).toEqual([ME]);
    expect(w.net.opened).toEqual([]);
    w.t.push.dispose();
  });

  it("app relays (function of the account): only those relays", async () => {
    const asked: string[] = [];
    const w = await ready(
      world(standard().set(R2, { events: [reply] }), {
        options: {
          relays: async (account) => {
            asked.push(account);
            return [R2];
          },
        },
      }),
    );
    expect((await warm(w)).verified?.relay).toBe(R2);
    expect(asked).toEqual([ME]);
    expect(new Set(w.net.opened)).toEqual(new Set([R2]));
    w.t.push.dispose();
  });

  it("no relays at all (no NIP-65 list, nothing applied): noRelays + sync", async () => {
    const net = new FakeRelays().set(FB, { events: [] }).set(READ, { events: [reply] });
    const w = await ready(world(net));
    expect((await warm(w)).failure).toBe("noRelays");
    expect(w.syncs).toEqual([ME]);
    w.t.push.dispose();
  });

  it("a routing/event mismatch (kind, category) is invalid + sync", async () => {
    const w = await ready(world(standard()));
    expect((await warm(w, routing({ kind: 7, category: "reaction" }))).failure).toBe("invalid");
    expect((await warm(w, routing({ id: "zz" }))).failure).toBe("invalid");
    expect(w.syncs).toEqual([ME, ME]);
    w.t.push.dispose();
  });

  it("another account: otherAccount after the account wait, nothing fetched", async () => {
    const w = await ready(world(standard()));
    await w.t.push.setAccount(TEST_PUBKEYS.alice);
    const click = await warm(w);
    expect(click).toMatchObject({ failure: "otherAccount", account: ME, forActiveAccount: false });
    expect(w.net.opened).toEqual([]);
    w.t.push.dispose();
  });

  it("waits for the account: a tap before setAccount is fetched once it is set", async () => {
    const w = world(standard(), { options: { tapTimeouts: { account: 2000 } } });
    await w.t.push.start();
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(20);
    expect(w.clicks).toEqual([]);
    await w.t.push.setAccount(ME);
    await until(() => w.clicks.length > 0);
    expect(w.clicks[0]?.verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it.each([
    ["test", routing({ type: "test", id: undefined })],
    ["wake", routing({ type: "wake" })],
    ["activation", routing({ type: "activation" })],
    ["dm", routing({ category: "dm", kind: 1059 })],
    ["generic", { type: "nonsense" }],
  ])("a %s click is delivered but never fetched", async (_n, r) => {
    const w = await ready(world(standard()));
    const click = await warm(w, r);
    expect(click.verified).toBeUndefined();
    expect(click.failure).toBeUndefined();
    expect(w.net.opened).toEqual([]);
    expect(w.syncs).toEqual([]);
    w.t.push.dispose();
  });

  it("the NIP-65 list is cached in the store (24 h)", async () => {
    const w = await ready(world(standard()));
    await warm(w);
    expect(await w.t.store.getValue(nip65Key(ME))).toMatchObject({ relays: [READ] });
    await warm(w);
    expect(w.filters(FB)).toHaveLength(1);
    w.t.clock.advance(86_400_001);
    await warm(w);
    expect(w.filters(FB)).toHaveLength(2);
    w.t.push.dispose();
  });

  it("an always-true verifier still cannot pass a forged event, foreign relay or wrong recipient", async () => {
    const toOther = finalizeEvent(
      { kind: 1, created_at: AT, tags: [["p", TEST_PUBKEYS.alice]], content: "x" },
      TEST_SECRET_KEYS.author,
    );
    const net = new FakeRelays()
      .set(READ, { events: [forgedContent, toOther] })
      .set(FOREIGN, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ], verifier: () => true } }));
    expect((await warm(w)).failure).toBe("notFound");
    expect((await warm(w, routing({ id: toOther.id }))).failure).toBe("invalid");
    expect(w.net.opened).not.toContain(FOREIGN);
    w.t.push.dispose();
  });

  it.each<[string, Verifier]>([
    ["false", () => false],
    [
      "a throw",
      () => {
        throw new Error("x");
      },
    ],
    ["a promise of false", async () => false],
    ["a rejection", () => Promise.reject(new Error("x"))],
  ])("the injected verifier decides: %s → nothing accepted + sync", async (_n, verifier) => {
    const w = await ready(world(standard(), { options: { verifier, relays: [READ] } }));
    expect((await warm(w)).failure).toBe("notFound");
    expect(w.syncs).toEqual([ME]);
    w.t.push.dispose();
    // Not the NIP-65 list either: no approved relays.
    const v = await ready(world(standard(), { options: { verifier } }));
    expect((await warm(v)).failure).toBe("noRelays");
    v.t.push.dispose();
  });
});

describe("attached relays (NIP-11 back-link)", () => {
  const attachedOnly = (nip11: unknown) =>
    new FakeRelays().set(FB, { events: [] }).set(ATT, { events: [reply], nip11 });

  it("confirmed and applied.attached on: approved", async () => {
    const w = await ready(world(attachedOnly({ push_gateway: `${ORIGIN}/somewhere` })), true);
    expect((await warm(w)).verified?.relay).toBe(ATT);
    expect(w.net.nip11Requests).toEqual([
      { url: "https://attached.example/", accept: "application/nostr+json" },
    ]);
    expect(w.t.push.state.gateway?.attachedRelays).toEqual([ATT]);
    w.t.push.dispose();
  });

  it.each([
    ["another gateway", { push_gateway: "https://evil.example" }],
    ["no push_gateway", { name: "relay" }],
    ["no NIP-11 document", undefined],
  ])("unconfirmed (%s): never approved", async (_n, nip11) => {
    const w = await ready(world(attachedOnly(nip11)), true);
    expect((await warm(w)).failure).toBe("noRelays");
    expect(w.filters(ATT).every((f) => f.ids === undefined)).toBe(true);
    expect(w.t.push.state.gateway?.attachedRelays).toEqual([]);
    w.t.push.dispose();
  });

  it("confirmed but applied.attached off (or nothing applied): not approved", async () => {
    const w = await ready(world(attachedOnly({ push_gateway: ORIGIN })));
    expect((await warm(w)).failure).toBe("noRelays");
    w.t.push.dispose();
  });

  it("a routing of another gateway gets neither its attached nor its fallback relays", async () => {
    const net = attachedOnly({ push_gateway: ORIGIN }).set(FB, { events: [relayList] });
    const w = await ready(world(net), true);
    expect((await warm(w, routing({ gateway: "https://other.example" }))).failure).toBe("noRelays");
    expect(w.filters(FB)).toEqual([]);
    w.t.push.dispose();
  });

  it("extra relays applied at the gateway are approved", async () => {
    const net = new FakeRelays().set(FB, { events: [] }).set(EXTRA, { events: [reply] });
    const w = await ready(world(net), true);
    await w.t.manager.update((s) => {
      const a = s.accounts[ME];
      if (!a?.applied?.relays) {
        return undefined;
      }
      a.applied.relays = { ...a.applied.relays, extra: [EXTRA] };
      return s;
    });
    expect((await warm(w)).verified?.relay).toBe(EXTRA);
    w.t.push.dispose();
  });
});

describe("cold taps", () => {
  const TAP = "Tap_id-0123456789abcd";
  const coldHref = `https://app.example/home#x=1&${TAP_FRAGMENT_PARAM}=${TAP}`;
  const store = async (w: World, shownAtOffset = 0) =>
    w.t.store.setValue(tapKey(TAP), {
      ...routing({ tap: TAP }),
      shownAt: Math.floor(w.t.clock.now() / 1000) - shownAtOffset,
    });

  it("clears the fragment first, then takes the record; buffered until a handler, delivered once", async () => {
    const order: string[] = [];
    const w = world(standard(), {
      href: coldHref,
      handler: false,
      options: {
        clearTapFragment: async (url) => {
          order.push(`clear ${url.href}`);
          order.push(`record ${(await w.t.store.getValue(tapKey(TAP))) ? "present" : "gone"}`);
        },
      },
    });
    await store(w);
    await ready(w);
    await settle(100);
    expect(order).toEqual(["clear https://app.example/home#x=1", "record present"]);
    expect(await w.t.store.getValue(tapKey(TAP))).toBeUndefined();
    const got: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      got.push(c);
    });
    await until(() => got.length > 0);
    expect(got[0]).toMatchObject({ source: "cold", verified: { event: reply, relay: READ } });
    expect(await w.t.push.handleColdTap()).toBe(false);
    const late: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      late.push(c);
    });
    await settle(30);
    expect(got).toHaveLength(1);
    expect(late).toEqual([]);
    w.t.push.dispose();
  });

  it.each([
    ["memory store", () => new MemoryRecordStore()],
    [
      "IndexedDB",
      () =>
        new IndexedDbRecordStore({ indexedDB: new IDBFactory() }) as unknown as MemoryRecordStore,
    ],
  ])(
    "gate G5 (%s): two tabs on the same cold tap deliver one click with a target",
    async (_n, make) => {
      const shared = make();
      const net = standard();
      const a = world(net, { href: coldHref, store: shared });
      const b = world(net, { href: coldHref, store: shared });
      await store(a);
      await Promise.all([ready(a), ready(b)]);
      await until(() => a.clicks.length + b.clicks.length >= 2);
      await settle(50);
      const clicks = [...a.clicks, ...b.clicks];
      expect(clicks).toHaveLength(2);
      expect(clicks.filter((c) => c.target)).toEqual([
        expect.objectContaining({ source: "cold", target: { id: reply.id, relation: "self" } }),
      ]);
      expect(clicks.filter((c) => !c.target)).toEqual([
        {
          source: "cold",
          account: null,
          forActiveAccount: false,
          type: "generic",
          failure: "noRecord",
        },
      ]);
      a.t.push.dispose();
      b.t.push.dispose();
    },
  );

  it("the default clear uses history.replaceState", async () => {
    const w = world(standard(), { href: coldHref });
    await store(w);
    await ready(w);
    await until(() => w.clicks.length > 0);
    expect(w.cleared).toEqual(["https://app.example/home#x=1"]);
    expect(w.clicks[0]?.source).toBe("cold");
    w.t.push.dispose();
  });

  it("listen.coldTap false: start leaves it; handleColdTap handles it", async () => {
    const w = world(standard(), { href: coldHref, options: { listen: { coldTap: false } } });
    await store(w);
    await ready(w);
    await settle(30);
    expect(w.cleared).toEqual([]);
    expect(await w.t.store.getValue(tapKey(TAP))).toBeDefined();
    expect(await w.t.push.handleColdTap()).toBe(true);
    await until(() => w.clicks.length > 0);
    expect(w.clicks[0]?.verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("no record: noRecord; an expired record: expired (fragment cleared either way)", async () => {
    const a = world(standard(), { href: coldHref });
    await ready(a);
    await until(() => a.clicks.length > 0);
    expect(a.clicks[0]).toMatchObject({ source: "cold", failure: "noRecord", account: null });
    expect(a.cleared).toHaveLength(1);
    a.t.push.dispose();

    const b = world(standard(), { href: coldHref });
    await store(b, 8 * 86400);
    await ready(b);
    await until(() => b.clicks.length > 0);
    expect(b.clicks[0]?.failure).toBe("expired");
    expect(b.net.opened).toEqual([]);
    b.t.push.dispose();
  });

  it("no fragment: nothing happens", async () => {
    const w = await ready(world(standard()));
    expect(await w.t.push.handleColdTap()).toBe(false);
    expect(w.cleared).toEqual([]);
    w.t.push.dispose();
  });
});

describe("review r1 fixes", () => {
  const DEAD = "wss://silent.example/";
  const list = (url: string, at: number) =>
    finalizeEvent(
      { kind: 10002, created_at: at, tags: [["r", url]], content: "" },
      TEST_SECRET_KEYS.recipient,
    );
  // The per-relay timeout (fetch / 2) is longer than the relay budget: a silent lookup relay
  // stays open until the budget ends.
  const fast = { account: 300, relays: 600, fetch: 2000 };

  it("M1: one silent lookup relay does not hide the list another one returned", async () => {
    const net = new FakeRelays()
      .set(FB, { events: [relayList] })
      .set(DEAD, { silent: true })
      .set(READ, { events: [reply] });
    const w = await ready(world(net, { fallback: [FB, DEAD], options: { tapTimeouts: fast } }));
    expect((await warm(w)).verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("M1: every lookup relay silent: the cached list is used, even an expired one", async () => {
    const net = new FakeRelays().set(FB, { silent: true }).set(READ, { events: [reply] });
    const w = await ready(world(net, { options: { tapTimeouts: fast } }));
    await w.t.store.setValue(nip65Key(ME), { relays: [READ], createdAt: 1, at: 0 });
    expect((await warm(w)).verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("M1: a NIP-11 check that hangs does not use up the budget before the cached list", async () => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(
      world(net, { nip11: () => new Promise<Response>(() => {}), options: { tapTimeouts: fast } }),
    );
    await w.t.store.setValue(nip65Key(ME), { relays: [READ], createdAt: 1, at: w.t.clock.now() });
    expect((await warm(w)).verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("M1: a hanging NIP-11 check leaves the lookup half of the budget", async () => {
    const net = new FakeRelays().set(FB, { events: [relayList] }).set(READ, { events: [reply] });
    const w = await ready(
      world(net, { nip11: () => new Promise<Response>(() => {}), options: { tapTimeouts: fast } }),
    );
    expect((await warm(w)).verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("m1: behind 4 silent relays the 5th is still reached (per-relay timeout)", async () => {
    const dead = [1, 2, 3, 4].map((i) => `wss://dead${i}.example/`);
    const net = new FakeRelays().set(READ, { events: [reply] });
    for (const d of dead) {
      net.set(d, { silent: true });
    }
    const w = await ready(
      world(net, { options: { relays: [...dead, READ], tapTimeouts: { fetch: 800 } } }),
    );
    expect((await warm(w)).verified?.relay).toBe(READ);
    w.t.push.dispose();
  });

  it("m2: forActiveAccount is computed when the click is delivered", async () => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ] }, handler: false }));
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(100);
    await w.t.push.setAccount(TEST_PUBKEYS.alice);
    const got: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      got.push(c);
    });
    await settle(10);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      account: ME,
      forActiveAccount: false,
      verified: { relay: READ },
    });
    w.t.push.dispose();
  });

  it("m3: subscribe, unsubscribe, subscribe in one tick: the live handler gets the buffer", async () => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ] }, handler: false }));
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(100);
    const a: NotificationClick[] = [];
    const b: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      a.push(c);
    })();
    w.t.push.onNotificationClick((c) => {
      b.push(c);
    });
    await settle(10);
    expect([a.length, b.length]).toEqual([0, 1]);
    expect(b[0]?.forActiveAccount).toBe(true);
    // Everyone unsubscribed: the clicks keep waiting.
    const c: NotificationClick[] = [];
    w.t.push.onNotificationClick((x) => {
      c.push(x);
    })();
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(10);
    expect([b.length, c.length]).toEqual([2, 0]);
    w.t.push.dispose();
  });

  it("m4: dispose during relay approval: nothing opened, called or delivered afterwards", async () => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const verified: string[] = [];
    const w = await ready(
      world(net, {
        options: {
          relays: async () => {
            await settle(80);
            return [READ];
          },
          verifier: (e) => {
            verified.push(e.id);
            return verifyEvent(e);
          },
        },
      }),
    );
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(20);
    w.t.push.dispose();
    await settle(200);
    expect(net.opened).toEqual([]);
    expect(verified).toEqual([]);
    expect(w.clicks).toEqual([]);
  });

  it("m4: disposed while the tap waits for its account: the app's relays are not asked", async () => {
    const asked: string[] = [];
    const w = await ready(
      world(standard(), {
        options: {
          relays: (account) => {
            asked.push(account);
            return [READ];
          },
        },
      }),
    );
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    w.t.push.dispose();
    await settle(50);
    expect(asked).toEqual([]);
    expect(w.net.opened).toEqual([]);
  });

  it("m4: dispose during the fetch closes the sockets; nothing delivered", async () => {
    const net = new FakeRelays().set(READ, { events: [reply], delayMs: 200 });
    const w = await ready(world(net, { options: { relays: [READ] } }));
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await until(() => net.reqs(READ).length > 0);
    w.t.push.dispose();
    await settle(300);
    expect(net.live.size).toBe(0);
    expect(w.clicks).toEqual([]);
  });

  it("m4: disposed right after start(): the cold-tap fragment and record are left alone", async () => {
    const TAP = "Tap_id-0123456789abcd";
    const w = world(standard(), {
      href: `https://app.example/home#${TAP_FRAGMENT_PARAM}=${TAP}`,
    });
    await w.t.store.setValue(tapKey(TAP), {
      ...routing({ tap: TAP }),
      shownAt: Math.floor(w.t.clock.now() / 1000),
    });
    void w.t.push.start();
    w.t.push.dispose();
    await settle(50);
    expect(w.cleared).toEqual([]);
    expect(await w.t.store.getValue(tapKey(TAP))).toBeDefined();
  });

  it("m7: the newest kind:10002 wins over an older one served first", async () => {
    const net = new FakeRelays()
      .set(FB, { events: [list(R2, 100)] })
      .set(DEAD, { events: [list(READ, 200)], delayMs: 30 })
      .set(READ, { events: [reply] })
      .set(R2, { events: [reply] });
    const w = await ready(world(net, { fallback: [FB, DEAD] }));
    expect((await warm(w)).verified?.relay).toBe(READ);
    expect(w.net.opened).not.toContain(R2);
    w.t.push.dispose();
  });

  it("m7: the NIP-65 cache is per account", async () => {
    const net = new FakeRelays().set(FB, { events: [] }).set(READ, { events: [reply] });
    const w = await ready(world(net));
    await w.t.store.setValue(nip65Key(TEST_PUBKEYS.author), {
      relays: [READ],
      createdAt: 1,
      at: w.t.clock.now(),
    });
    expect((await warm(w)).failure).toBe("noRelays");
    expect(net.opened).not.toContain(READ);
    w.t.push.dispose();
  });

  it("nit: a verifier that hangs on the final check ends as notFound + sync", async () => {
    let n = 0;
    const verifier: Verifier = (e) =>
      e.kind === 1 && ++n === 2 ? new Promise<boolean>(() => {}) : verifyEvent(e);
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(
      world(net, { options: { relays: [READ], verifier, tapTimeouts: { fetch: 300 } } }),
    );
    expect((await warm(w)).failure).toBe("notFound");
    expect(w.syncs).toEqual([ME]);
    w.t.push.dispose();
  });

  it("m8: withClient's commit keeps the relay sources (or takes the gateway's)", async () => {
    const net = new FakeRelays().set(FB, { events: [] }).set(EXTRA, { events: [reply] });
    const w = await ready(world(net), true);
    await w.t.manager.update((s) => {
      const a = s.accounts[ME];
      if (!a?.applied?.relays) {
        return undefined;
      }
      a.applied.relays = { ...a.applied.relays, extra: [EXTRA] };
      return s;
    });
    const applied = w.t.push.state.applied;
    const settings = {
      categories: ["reply" as const],
      dm: false,
      id: w.t.manager.cached()?.accounts[ME]?.applied?.id as string,
      status: "active" as const,
      expiresAt: 1,
    };
    expect(applied).not.toBeNull();
    expect((await w.t.push.withClient((_c, low) => low.commit({ applied: settings }))).ok).toBe(
      true,
    );
    expect(w.t.manager.cached()?.accounts[ME]?.applied?.relays?.extra).toEqual([EXTRA]);
    expect((await warm(w)).verified?.relay).toBe(EXTRA);
    // Relays given with the settings replace them; another subscription drops the old ones.
    const relays = { ...fillRelays(undefined), extra: [R2] };
    await w.t.push.withClient((_c, low) => low.commit({ applied: { ...settings, relays } }));
    expect(w.t.manager.cached()?.accounts[ME]?.applied?.relays?.extra).toEqual([R2]);
    await w.t.push.withClient((_c, low) => low.commit({ applied: { ...settings, id: "other" } }));
    expect(w.t.manager.cached()?.accounts[ME]?.applied?.relays).toBeUndefined();
    w.t.push.dispose();
  });
});

describe("review r2 fixes", () => {
  const list = (url: string, at: number) =>
    finalizeEvent(
      { kind: 10002, created_at: at, tags: [["r", url]], content: "" },
      TEST_SECRET_KEYS.recipient,
    );
  const buffered = async (n: number): Promise<World> => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ] }, handler: false }));
    for (let i = 0; i < n; i++) {
      w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    }
    await settle(100);
    return w;
  };

  it("R2-4: a once-style handler takes one click; the rest wait for the next handler", async () => {
    const w = await buffered(3);
    const once: NotificationClick[] = [];
    const off = w.t.push.onNotificationClick((c) => {
      once.push(c);
      off();
    });
    await settle(10);
    const later: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      later.push(c);
    });
    await settle(10);
    expect([once.length, later.length]).toEqual([1, 2]);
    w.t.push.dispose();
  });

  it("R2-4: a handler that disposes the manager gets no further click", async () => {
    const w = await buffered(2);
    const got: NotificationClick[] = [];
    w.t.push.onNotificationClick((c) => {
      got.push(c);
      w.t.push.dispose();
    });
    await settle(10);
    expect(got).toHaveLength(1);
  });

  it("nit: taps leave no abort listener on the manager's lifetime signal", async () => {
    const net = new FakeRelays().set(READ, { events: [reply] });
    const w = await ready(world(net, { options: { relays: [READ] } }));
    for (let i = 0; i < 5; i++) {
      expect((await warm(w)).verified?.relay).toBe(READ);
    }
    expect(getEventListeners(w.t.manager.signal, "abort")).toHaveLength(0);
    w.t.push.dispose();
  });

  it("R2-2: the documented commit usage type-checks and stores the gateway's relays (a copy)", async () => {
    const net = new FakeRelays().set(FB, { events: [] }).set(EXTRA, { events: [reply] });
    const w = await ready(world(net, { external: true }), true);
    const applied = w.t.push.state.applied as PushSettings;
    const id = applied.id;
    let given: { extra: string[] } | undefined;
    const r = await w.t.push.withClient(async (client, { commit }) => {
      const settings = await client.modify(id, () => ({ relays: { extra: [EXTRA] } }));
      given = settings.relays;
      return commit({ applied: { ...applied, relays: settings.relays } });
    });
    expect(r).toEqual({ ok: true, value: true });
    const stored = w.t.manager.cached()?.accounts[ME]?.applied?.relays;
    expect(stored?.extra).toEqual([EXTRA]);
    given?.extra.push("wss://later.example/");
    expect(stored).not.toBe(given);
    expect(w.t.manager.cached()?.accounts[ME]?.applied?.relays?.extra).toEqual([EXTRA]);
    expect((await warm(w)).verified?.relay).toBe(EXTRA);
    w.t.push.dispose();
  });

  it("nit: the committed relays are stored as a copy (an IndexedDB store clones; a Proxy would not)", async () => {
    /** Writes like IndexedDB: the new value is structured-cloned, so a Proxy throws DataCloneError. */
    class StructuredStore extends MemoryRecordStore {
      override updateValue<T>(key: string, fn: (current: T | undefined) => T | undefined) {
        return super.updateValue<T>(key, (cur) => {
          const next = fn(cur);
          structuredClone(next);
          return next;
        });
      }
    }
    const net = new FakeRelays().set(FB, { events: [] }).set(EXTRA, { events: [reply] });
    const w = await ready(world(net, { external: true, store: new StructuredStore() }), true);
    const applied = w.t.push.state.applied as PushSettings;
    const r = await w.t.push.withClient(async (client, { commit }) => {
      const settings = await client.modify(applied.id, () => ({ relays: { extra: [EXTRA] } }));
      // As an app's reactive state would hand it over.
      return commit({ applied: { ...applied, relays: new Proxy(settings.relays, {}) } });
    });
    expect(r).toEqual({ ok: true, value: true });
    expect(w.t.manager.cached()?.accounts[ME]?.applied?.relays?.extra).toEqual([EXTRA]);
    w.t.push.dispose();
  });

  it("untested branch: dispose stops the kind:10002 lookup (sockets closed at once)", async () => {
    const net = new FakeRelays().set(FB, { silent: true }).set(READ, { events: [reply] });
    const w = await ready(
      world(net, { options: { tapTimeouts: { account: 300, relays: 3000, fetch: 8000 } } }),
    );
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await until(() => net.reqs(FB).length > 0);
    w.t.push.dispose();
    await settle(50);
    expect(net.live.size).toBe(0);
    expect(net.opened).not.toContain(READ);
  });

  it("untested branch: disposed while the fragment is cleared: the record is not taken", async () => {
    const TAP = "Tap_id-0123456789abcd";
    const w = world(standard(), {
      href: `https://app.example/home#${TAP_FRAGMENT_PARAM}=${TAP}`,
      options: {
        clearTapFragment: async () => {
          await settle(10);
          w.t.push.dispose();
        },
      },
    });
    await w.t.store.setValue(tapKey(TAP), {
      ...routing({ tap: TAP }),
      shownAt: Math.floor(w.t.clock.now() / 1000),
    });
    await w.t.push.start();
    await settle(50);
    expect(await w.t.store.getValue(tapKey(TAP))).toBeDefined();
    expect(w.clicks).toEqual([]);
  });

  it("untested branch: an older list found by the lookup does not replace a newer cached one", async () => {
    const net = new FakeRelays()
      .set(FB, { events: [list(R2, 100)] })
      .set(READ, { events: [reply] })
      .set(R2, { events: [reply] });
    const w = await ready(world(net));
    await w.t.store.setValue(nip65Key(ME), { relays: [READ], createdAt: 300, at: 0 });
    expect((await warm(w)).verified?.relay).toBe(READ);
    expect(net.opened).not.toContain(R2);
    expect(await w.t.store.getValue(nip65Key(ME))).toMatchObject({
      relays: [READ],
      createdAt: 300,
    });
    w.t.push.dispose();
  });

  it("optional: a verifier that hangs on the NIP-98 event cannot hold the lock", async () => {
    const w = await ready(
      world(standard(), {
        options: {
          signTimeoutMs: 100,
          verifier: (e) => (e.kind === 27235 ? new Promise<boolean>(() => {}) : verifyEvent(e)),
        },
      }),
    );
    const started = Date.now();
    const out = await w.t.push.enable();
    expect(out).toMatchObject({
      ok: false,
      reason: "signerUnavailable",
      detail: "verifierTimeout",
    });
    expect(out.ok ? "" : safeSummary(out)).toBe("signerUnavailable verifierTimeout");
    expect(w.t.gateway.bodies("POST", /^\/v1\/subscriptions$/)).toHaveLength(0);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(w.t.push.state.busy).toBeNull();
    w.t.push.dispose();
  });
});

describe("F3: the app's relays are authoritative, so no NIP-11 check runs", () => {
  const ATT2 = "wss://attached-two.example/";
  /** The event at both attached relays and at READ; only ATT names this gateway back. */
  const both = () =>
    new FakeRelays()
      .set(FB, { events: [] })
      .set(READ, { events: [reply] })
      .set(ATT, { events: [reply], nip11: { push_gateway: ORIGIN } })
      .set(ATT2, { events: [reply], nip11: { push_gateway: "https://evil.example" } });
  const withTwoAttached = (w: World): World => {
    w.t.gateway.meta.attached_relays = [ATT, ATT2];
    return w;
  };

  it("with relays: no NIP-11 request, attachedRelays stays [], the app's relays are approved as given", async () => {
    const w = await ready(withTwoAttached(world(both(), { options: { relays: [READ] } })), true);
    const click = await warm(w);
    expect(click.verified?.relay).toBe(READ);
    await w.t.push.setGateway(ORIGIN);
    await settle(20);
    expect(w.net.nip11Requests).toEqual([]);
    expect(w.t.push.state.gateway?.attachedRelays).toEqual([]);
    // Attached relays are not asked either, confirmed or not.
    expect([...w.filters(ATT), ...w.filters(ATT2)]).toEqual([]);
    w.t.push.dispose();
  });

  it("with relays: []: still nothing approved (no attached relay instead)", async () => {
    const w = await ready(withTwoAttached(world(both(), { options: { relays: [] } })), true);
    expect((await warm(w)).failure).toBe("noRelays");
    expect(w.net.nip11Requests).toEqual([]);
    w.t.push.dispose();
  });

  it("without relays: the back-link check runs and an unconfirmed attached relay is never approved", async () => {
    const net = both().set(READ, { events: [] });
    const w = await ready(withTwoAttached(world(net)), true);
    await until(() => (w.t.push.state.gateway?.attachedRelays.length ?? 0) > 0);
    expect(w.net.nip11Requests.map((r) => r.url).sort()).toEqual([
      "https://attached-two.example/",
      "https://attached.example/",
    ]);
    expect(w.t.push.state.gateway?.attachedRelays).toEqual([ATT]);
    expect((await warm(w)).verified?.relay).toBe(ATT);
    expect(w.filters(ATT2).filter((f) => f.ids !== undefined)).toEqual([]);
    w.t.push.dispose();
  });
});

describe("F2: setAccount(undefined) makes the account unknown again", () => {
  it("state loading, and a tap waits for its account instead of ending as otherAccount", async () => {
    const w = await ready(world(standard(), { options: { tapTimeouts: { account: 3000 } } }));
    expect(w.t.push.state.status).toBe("off");
    await w.t.push.setAccount(undefined);
    expect(w.t.push.state).toMatchObject({ account: undefined, status: "loading" });
    const n = w.clicks.length;
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(1200);
    expect(w.clicks.length).toBe(n);
    await w.t.push.setAccount(ME);
    await until(() => w.clicks.length > n);
    expect(w.clicks[n]).toMatchObject({ verified: { relay: READ }, forActiveAccount: true });
    expect(w.clicks[n]?.failure).toBeUndefined();
    w.t.push.dispose();
  });

  it("anything but a lowercase hex pubkey, null or undefined throws TypeError", async () => {
    const w = world(standard());
    await expect(w.t.push.setAccount("npub1xyz")).rejects.toThrow(TypeError);
    await expect(w.t.push.setAccount(ME.toUpperCase())).rejects.toThrow(TypeError);
    await expect(w.t.push.setAccount(null)).resolves.toBeUndefined();
    await expect(w.t.push.setAccount()).resolves.toBeUndefined();
    expect(w.t.push.state.account).toBeUndefined();
    w.t.push.dispose();
  });
});

describe("F10: a tap for another account than the known active one ends early", () => {
  const OTHER = TEST_PUBKEYS.bob;
  const slow = { tapTimeouts: { account: 5000, relays: 1500, fetch: 1500 } };

  it("the other account stays: otherAccount after about the 1 s grace, not tapTimeouts.account", async () => {
    const w = await ready(world(standard(), { options: slow }));
    await w.t.push.setAccount(OTHER);
    const at = Date.now();
    const click = await warm(w);
    const took = Date.now() - at;
    expect(click.failure).toBe("otherAccount");
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3000);
    w.t.push.dispose();
  });

  it("switched to the tap's account within the grace: delivered for it", async () => {
    const w = await ready(world(standard(), { options: slow }));
    await w.t.push.setAccount(OTHER);
    const n = w.clicks.length;
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(300);
    await w.t.push.setAccount(ME);
    await until(() => w.clicks.length > n);
    expect(w.clicks[n]).toMatchObject({ verified: { relay: READ }, forActiveAccount: true });
    expect(w.clicks[n]?.failure).toBeUndefined();
    w.t.push.dispose();
  });

  it("signed out (null) is not another account: the tap waits for tapTimeouts.account", async () => {
    const w = await ready(world(standard(), { options: { tapTimeouts: { account: 2500 } } }));
    await w.t.push.setAccount(null);
    const n = w.clicks.length;
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await settle(1500);
    expect(w.clicks.length).toBe(n);
    await w.t.push.setAccount(ME);
    await until(() => w.clicks.length > n);
    expect(w.clicks[n]?.verified?.relay).toBe(READ);
    w.t.push.dispose();
  });
});

describe("F8: a RelaySource function gets a signal", () => {
  const fast = { account: 300, relays: 300, fetch: 1500 };

  it("one-argument functions keep working; an answer in time leaves the signal alone", async () => {
    let signal: AbortSignal | undefined;
    const oneArg = (account: string) => (account === ME ? [READ] : []);
    const w = await ready(world(standard(), { options: { relays: oneArg } }));
    expect((await warm(w)).verified?.relay).toBe(READ);
    const v = await ready(
      world(standard(), {
        options: {
          relays: (_a, opts) => {
            signal = opts.signal;
            return [READ];
          },
        },
      }),
    );
    expect((await warm(v)).verified?.relay).toBe(READ);
    expect(signal?.aborted).toBe(false);
    w.t.push.dispose();
    v.t.push.dispose();
  });

  it("aborted when tapTimeouts.relays passes", async () => {
    let signal: AbortSignal | undefined;
    const w = await ready(
      world(standard(), {
        options: {
          tapTimeouts: fast,
          relays: (_a, opts) => {
            signal = opts.signal;
            return new Promise(() => {});
          },
        },
      }),
    );
    expect((await warm(w)).failure).toBe("noRelays");
    expect(signal?.aborted).toBe(true);
    w.t.push.dispose();
  });

  it("aborted by dispose()", async () => {
    let signal: AbortSignal | undefined;
    const w = await ready(
      world(standard(), {
        options: {
          tapTimeouts: { ...fast, relays: 5000 },
          relays: (_a, opts) => {
            signal = opts.signal;
            return new Promise(() => {});
          },
        },
      }),
    );
    w.t.serviceWorker.post({ type: MESSAGE_CLICK, notification: routing() });
    await until(() => signal !== undefined);
    expect(signal?.aborted).toBe(false);
    w.t.push.dispose();
    expect(signal?.aborted).toBe(true);
  });
});

describe("F4: one log-safe line per delivered click", () => {
  it("source, type and the failure or target/none; no ids, accounts or relays", async () => {
    const lines: string[] = [];
    const log = (op: string, summary: string) => lines.push(`${op} ${summary}`);
    const w = await ready(world(standard(), { options: { log } }));
    await warm(w);
    await warm(w, routing({ type: "test", category: undefined }));
    await w.t.push.setAccount(TEST_PUBKEYS.bob);
    await warm(w);
    const taps = lines.filter((l) => l.startsWith("tap "));
    expect(taps).toEqual([
      "tap warm event target",
      "tap warm test none",
      "tap warm event otherAccount",
    ]);
    for (const l of lines) {
      expect(l).not.toMatch(/[0-9a-f]{16}|wss?:|https?:/);
    }
    w.t.push.dispose();
  });
});

describe("lazy loading: start() called, not awaited, before handleMessage (README, P5 D1)", () => {
  for (const name of ["default relay source", "app relays"] as const) {
    it(`${name}: a click is verified while the upkeep waits for another tab's lock`, async () => {
      const w = world(standard(), {
        options: {
          listen: { serviceWorkerMessages: false },
          ...(name === "app relays" ? { relays: [READ] } : {}),
        },
      });
      // Another tab holds the nostr-push lock (e.g. its operation waits for a signer prompt).
      let release = () => {};
      void w.t.locks.request(
        "nostr-push",
        () =>
          new Promise<void>((r) => {
            release = r;
          }),
      );
      void w.t.push.setAccount(ME);
      let started = false;
      void w.t.push.start().then(() => {
        started = true;
      });
      expect(await w.t.push.handleMessage({ type: MESSAGE_CLICK, notification: routing() })).toBe(
        true,
      );
      await until(() => w.clicks.length > 0);
      expect(w.clicks[0]).toMatchObject({ verified: { event: reply, relay: READ } });
      expect(started).toBe(false);
      release();
      await until(() => started);
      w.t.push.dispose();
    });
  }
});
