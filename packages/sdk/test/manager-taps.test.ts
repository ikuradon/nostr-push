/**
 * Manager tap pipeline (design §7) and approved relays (§6.2) on fake relays: what is fetched,
 * from where, what is accepted, and what reaches `onNotificationClick`.
 */
import { finalizeEvent, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { MESSAGE_CLICK } from "@nostr-push/sw/messages";
import { tapKey } from "@nostr-push/sw/store";
import { describe, expect, it } from "vitest";
import { TAP_FRAGMENT_PARAM } from "../src/index.ts";
import type { NostrPushOptions, NotificationClick, Verifier } from "../src/manager/index.ts";
import { nip65Key } from "../src/manager/relay-source.ts";
import { FakeRelays } from "../src/testing/fake-relays.ts";
import { createTestPush, FakeGateway, fakeSigner, type TestPush } from "../src/testing/index.ts";
import { verifyEvent } from "../src/verify.ts";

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
  t: TestPush;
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
  o: { options?: NostrPushOptions; href?: string; handler?: boolean } = {},
): World => {
  const gateway = new FakeGateway(ORIGIN, { attached_relays: [ATT], fallback_relays: [FB] });
  gateway.elsewhere = net.fetch;
  const loc = { href: o.href ?? "https://app.example/home" };
  const cleared: string[] = [];
  const t = createTestPush({
    gateway,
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
