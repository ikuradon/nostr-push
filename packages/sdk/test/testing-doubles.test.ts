import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import {
  createFakeGateway,
  createTestPush,
  FakeBroadcastHub,
  FakeClock,
  FakeGateway,
  FakeLocks,
  FakePushManager,
  FakeServiceWorker,
  fakeBroadcastChannel,
  fakeLocks,
  fakeNotification,
  fakePushManager,
  fakeRelays,
  fakeServiceWorker,
  fakeSigner,
  idle,
  tamperedEvent,
} from "@nostr-push/sdk/testing";
import { tapKey } from "@nostr-push/sw/store";
import { IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  MemoryRecordStore,
  NostrPushClient,
  queryVerified,
  subscribeWithKey,
  TAP_FRAGMENT_PARAM,
} from "../src/index.ts";
import type { NotificationClick } from "../src/manager/index.ts";

// listValues (tap pruning) uses the global IDBKeyRange.
(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

const E = { keys: { p256dh: "BAAA", auth: "AAAA" } };

describe("test doubles", () => {
  it("fakeSigner counts prompts, refuses, and switches accounts", async () => {
    const other = generateSecretKey();
    const s = fakeSigner({ switchTo: { secretKey: other, afterPrompts: 1 } });
    const first = await s.getPublicKey();
    const ev = await s.signEvent({ kind: 1, created_at: 1, tags: [], content: "" });
    expect(verifyEvent(ev)).toBe(true);
    expect(ev.pubkey).toBe(getPublicKey(other));
    expect(first).not.toBe(ev.pubkey);
    expect(s.prompts).toBe(2);
    s.reject = true;
    await expect(s.getPublicKey()).rejects.toThrow("user rejected");
  });

  it("fakeSigner hangs when asked", async () => {
    const s = fakeSigner({ hang: true });
    const r = await Promise.race([
      s.getPublicKey().then(() => "answered"),
      new Promise((r) => setTimeout(() => r("pending"), 20)),
    ]);
    expect(r).toBe("pending");
  });

  it("FakeGateway: failNext, hold, seed and PUT endpoint_exists", async () => {
    const gw = new FakeGateway();
    const alice = fakeSigner({ secretKey: TEST_SECRET_KEYS.alice });
    const store = new MemoryRecordStore();
    const client = new NostrPushClient({
      gateway: gw.origin,
      store,
      signer: alice,
      fetch: gw.fetch,
    });
    gw.failNext({ status: 429, code: "rate", retryAfter: 7 }, { method: "POST" });
    await expect(
      client.create({ subscription: { endpoint: "https://web.push.apple.com/a", ...E } }),
    ).rejects.toMatchObject({ status: 429, code: "rate", retryAfter: 7 });
    gw.failNext("network");
    await expect(client.list()).rejects.toThrow("network error");
    const held = gw.hold({ method: "POST", path: /^\/v1\/subscriptions$/ });
    const created = client.create({
      subscription: { endpoint: "https://web.push.apple.com/a", ...E },
    });
    await held.reached;
    held.release();
    const { settings } = await created;
    const other = gw.seed(alice.pubkey, "https://web.push.apple.com/b");
    await expect(
      client.replaceEndpoint(settings.id, { endpoint: "https://web.push.apple.com/b", ...E }),
    ).rejects.toMatchObject({ code: "endpoint_exists", existingId: other.id });
    // Answers injected with failNext are not in `seen`; handled requests are.
    expect(gw.bodies("POST", /^\/v1\/subscriptions$/)).toHaveLength(1);
  });

  it("FakePushManager, notification, service worker, locks and channels", async () => {
    const pm = new FakePushManager();
    const gw = new FakeGateway();
    const { subscription } = await subscribeWithKey(pm, gw.meta.vapid_public_key);
    expect(pm.subscribes).toBe(1);
    const rotated = pm.rotateEndpoint();
    expect(rotated.endpoint).not.toBe(subscription.endpoint);
    expect(rotated.vapidPublicKey).toBe(pm.subscription?.vapidPublicKey);

    const n = fakeNotification();
    n.answer = "denied";
    expect(await n.requestPermission()).toBe("denied");
    expect(n.prompts).toBe(1);

    const sw = new FakeServiceWorker(pm);
    const got: unknown[] = [];
    const l = (e: { data: unknown }) => got.push(e.data);
    sw.addEventListener("message", l);
    sw.post({ type: "x" });
    sw.removeEventListener("message", l);
    sw.post({ type: "y" });
    expect(got).toEqual([{ type: "x" }]);
    expect((await sw.ready).pushManager).toBe(pm);

    const locks = new FakeLocks();
    const order: string[] = [];
    let release = () => {};
    const first = locks.request("n", () =>
      new Promise<void>((r) => (release = r)).then(() => {
        order.push("a");
      }),
    );
    const second = locks.request("n", async () => {
      order.push("b");
    });
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["a", "b"]);

    const hub = new FakeBroadcastHub();
    const a = hub.open("nostr-push");
    const b = hub.open("nostr-push");
    const seen: unknown[] = [];
    b.addEventListener("message", (e) => seen.push(e.data));
    a.addEventListener("message", () => seen.push("echo"));
    a.postMessage({ type: "state" });
    await new Promise((r) => setTimeout(r, 1));
    expect(seen).toEqual([{ type: "state" }]);
  });
});

const client = (gateway: FakeGateway, signer = fakeSigner()) =>
  new NostrPushClient({
    gateway: gateway.origin,
    store: new MemoryRecordStore(),
    signer,
    fetch: gateway.fetch,
    now: () => gateway.now,
  });
const subscription = (n: string) => ({ endpoint: `https://web.push.apple.com/${n}`, ...E });

describe("createFakeGateway", () => {
  it("answers 429 limit at the account's subscription limit; gone ones do not count", async () => {
    const gateway = createFakeGateway({ maxSubscriptions: 1 });
    expect(gateway.meta.limits?.max_subscriptions_per_pubkey).toBe(1);
    const c = client(gateway);
    await c.create({ subscription: subscription("a") });
    const other = client(gateway, fakeSigner());
    await other.create({ subscription: subscription("b") });
    await expect(
      client(gateway).create({ subscription: subscription("c") }),
    ).resolves.toBeDefined();
    await expect(c.create({ subscription: subscription("d") })).rejects.toMatchObject({
      status: 429,
      code: "limit",
    });
    gateway.setGone();
    await expect(c.create({ subscription: subscription("d") })).resolves.toBeDefined();
  });

  it("gone: renew is 409 gone; expiry: the subscription is deleted (404)", async () => {
    const gateway = createFakeGateway({ origin: "https://gw.example.com" });
    const c = client(gateway);
    const a = await c.create({ subscription: subscription("a") });
    gateway.setGone(a.settings.id);
    await expect(c.renew(a.settings.id)).rejects.toMatchObject({ status: 409, code: "gone" });
    gateway.expire(a.settings.id);
    await expect(c.read(a.settings.id)).rejects.toMatchObject({ status: 404 });
    expect(gateway.subs.size).toBe(0);
    expect(() => gateway.expire(a.settings.id)).toThrow("no subscription");
  });

  it("renew stores the expires_at it returns", async () => {
    const gateway = createFakeGateway();
    const c = client(gateway);
    const a = await c.create({ subscription: subscription("a") });
    const before = gateway.subs.get(a.settings.id)?.settings.expires_at;
    gateway.now += 100;
    const returned = await c.renew(a.settings.id);
    expect(returned).not.toBe(before);
    expect(gateway.subs.get(a.settings.id)?.settings.expires_at).toBe(returned);
  });

  it("failNext takes the request in the failure itself (a string path matches exactly)", async () => {
    const gateway = createFakeGateway();
    const c = client(gateway);
    gateway.failNext({ method: "GET", path: "/v1/subscriptions", status: 429, code: "rate" });
    await c.create({ subscription: subscription("a") });
    await expect(c.list()).rejects.toMatchObject({ status: 429, code: "rate" });
    expect(await c.list()).toHaveLength(1);
    gateway.failNext("loseResponse", { method: "POST", path: "/v1/subscriptions" });
    await expect(c.create({ subscription: subscription("b") })).rejects.toThrow("network error");
    expect(gateway.subs.size).toBe(2);
    expect(gateway.seen.at(-1)).toMatchObject({ method: "POST", auth: "nip98" });
  });
});

describe("createFakeGateway: down and metadata reads (P5 F4)", () => {
  it("down: every request fails as a network error, unrecorded, until cleared", async () => {
    const gateway = createFakeGateway();
    const c = client(gateway);
    gateway.down = true;
    await expect(c.metadata(true)).rejects.toThrow(TypeError);
    await expect(c.create({ subscription: subscription("a") })).rejects.toThrow("network error");
    await expect(c.create({ subscription: subscription("a") })).rejects.toThrow("network error");
    expect(gateway.seen).toHaveLength(0);
    expect(gateway.subs.size).toBe(0);
    gateway.down = false;
    await c.create({ subscription: subscription("a") });
    expect(gateway.subs.size).toBe(1);
  });

  it("records metadata reads in seen", async () => {
    const gateway = createFakeGateway();
    await client(gateway).metadata(true);
    expect(gateway.seen).toEqual([
      { method: "GET", path: "/.well-known/nostr-push.json", auth: "none" },
    ]);
  });

  it("down models a gateway outage across the start() load and its upkeep retry", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await idle(t.push);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const tab = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
    });
    t.gateway.down = true;
    const reads = () => t.gateway.seen.filter((s) => s.path === "/.well-known/nostr-push.json");
    const before = reads().length;
    await tab.push.start();
    await tab.push.setAccount(t.signer.pubkey);
    await idle(tab.push);
    expect(tab.push.state).toMatchObject({ gateway: null, deviceGateway: t.gateway.origin });
    expect(reads()).toHaveLength(before);
    t.gateway.down = false;
    expect((await tab.push.setGateway(t.gateway.origin)).ok).toBe(true);
    expect(reads()).toHaveLength(before + 1);
  });
});

describe("factories and the manager on fakes", () => {
  it("each factory gives its fake", () => {
    expect(fakePushManager()).toBeInstanceOf(FakePushManager);
    expect(fakeServiceWorker()).toBeInstanceOf(FakeServiceWorker);
    expect(fakeLocks()).toBeInstanceOf(FakeLocks);
    expect(fakeBroadcastChannel()).toBeInstanceOf(FakeBroadcastHub);
    const clock = new FakeClock(5);
    clock.advance(10);
    expect(clock.now()).toBe(15);
  });

  const note = finalizeEvent(
    { kind: 1, created_at: 1_764_719_990, tags: [["p", TEST_PUBKEYS.recipient]], content: "hi" },
    TEST_SECRET_KEYS.author,
  );
  const RELAY = "wss://read.example.com/";
  const routing = (gateway: string) => ({
    gateway,
    sub: "s",
    to: TEST_PUBKEYS.recipient,
    type: "event",
    id: note.id,
    kind: 1,
    category: "reply",
  });

  const tapping = async (relays: ReturnType<typeof fakeRelays>, fetcher = false) => {
    const t = createTestPush({
      relays,
      signer: fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }),
      options: { relays: [RELAY], ...(fetcher ? { fetcher: relays.fetcher } : {}) },
    });
    const clicks: NotificationClick[] = [];
    const syncs: string[] = [];
    t.push.onNotificationClick((c) => {
      clicks.push(c);
    });
    t.push.on("sync", (e) => syncs.push(e.account));
    await t.push.start();
    await t.push.setAccount(TEST_PUBKEYS.recipient);
    return { t, clicks, syncs };
  };
  const delivered = async (clicks: NotificationClick[]) => {
    for (let i = 0; i < 400 && clicks.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    return clicks[0];
  };

  it("warm tap, sync and endpoint-changed posted by the fake Service Worker", async () => {
    const relays = fakeRelays({ [RELAY]: [note] });
    const { t, clicks, syncs } = await tapping(relays);
    expect((await t.push.enable()).ok).toBe(true);
    t.serviceWorker.postClick(routing(t.gateway.origin));
    expect((await delivered(clicks))?.verified).toEqual({ event: note, relay: RELAY });
    t.serviceWorker.postSync(TEST_PUBKEYS.recipient);
    expect(syncs).toEqual([TEST_PUBKEYS.recipient]);
    const before = t.pushManager.rotateEndpoint().endpoint;
    t.serviceWorker.postEndpointChanged();
    await new Promise((r) => setTimeout(r, 20));
    await idle(t.push);
    expect([...t.gateway.subs.values()].map((s) => s.endpoint)).toEqual([before]);
    t.push.dispose();
  });

  it("cold tap: the fragment of `location` is cleared and the stored tap delivered", async () => {
    const ID = "Tap_id-0123456789abcd";
    const store = new MemoryRecordStore();
    await store.setValue(tapKey(ID), {
      ...routing("https://push.example.com"),
      shownAt: Math.floor(Date.now() / 1000),
    });
    const relays = fakeRelays({ [RELAY]: [note] });
    const location = { href: `https://app.example.com/#${TAP_FRAGMENT_PARAM}=${ID}` };
    const t = createTestPush({ store, relays, location, options: { relays: [RELAY] } });
    const clicks: NotificationClick[] = [];
    t.push.onNotificationClick((c) => {
      clicks.push(c);
    });
    await t.push.start();
    await t.push.setAccount(TEST_PUBKEYS.recipient);
    expect(await delivered(clicks)).toMatchObject({ source: "cold", verified: { relay: RELAY } });
    expect(t.location.href).toBe("https://app.example.com/");
    t.push.dispose();
  });

  it.each([
    ["a tampered event", () => fakeRelays({ [RELAY]: [tamperedEvent(note)] }), false],
    [
      "a source that was not asked",
      () => fakeRelays({ [RELAY]: { events: [note], reportAs: "wss://foreign.example.com/" } }),
      true,
    ],
  ])("%s is not accepted", async (_name, make, fetcher) => {
    const { t, clicks, syncs } = await tapping(make(), fetcher);
    t.serviceWorker.postClick(routing(t.gateway.origin));
    expect(await delivered(clicks)).toMatchObject({ failure: "notFound" });
    expect(syncs).toEqual([TEST_PUBKEYS.recipient]);
    t.push.dispose();
  });

  it("fakeRelays: its fetcher works with queryVerified, and a socket can be made to throw", async () => {
    const relays = fakeRelays({ [RELAY]: [note], "wss://blocked.example.com/": { throws: true } });
    const out = await queryVerified(
      relays.fetcher,
      { ids: [note.id] },
      ["wss://blocked.example.com/", RELAY],
      { verify: verifyEvent, timeoutMs: 2000 },
    );
    expect(out).toEqual([{ event: note, relay: RELAY }]);
    expect(() => relays.open("wss://blocked.example.com/")).toThrow("blocked");
  });

  it("createTestPush does not expose the manager's internals", () => {
    const t = createTestPush();
    expect(t).not.toHaveProperty("manager");
    t.push.dispose();
  });
});

describe("FakeGateway lists", () => {
  const list = (sk: Uint8Array, kind: number, createdAt: number) =>
    finalizeEvent({ kind, created_at: createdAt, tags: [], content: "" }, sk);

  it("keeps the newest per kind from create, POST /lists and PATCH, as Settings.lists", async () => {
    const gateway = new FakeGateway();
    const sk = TEST_SECRET_KEYS.alice;
    const c = client(gateway, fakeSigner({ secretKey: sk }));
    const k3 = list(sk, 3, 100);
    const { settings } = await c.create({ subscription: subscription("l"), lists: [k3] });
    expect(settings.lists).toEqual([{ kind: 3, id: k3.id, created_at: 100 }]);
    const older = list(sk, 3, 50);
    const mute = list(sk, 10000, 70);
    await c.updateLists(settings.id, [older, mute]);
    expect(gateway.lists(settings.id).map((e) => e.id)).toEqual([k3.id, mute.id]);
    const newer = list(sk, 3, 200);
    await c.change(settings.id, { lists: [newer] }, 2);
    expect((await c.read(settings.id)).lists).toEqual([
      { kind: 3, id: newer.id, created_at: 200 },
      { kind: 10000, id: mute.id, created_at: 70 },
    ]);
  });

  it("refuses another author's, a non-list kind and a bad signature (400); a 200 re-create ignores lists", async () => {
    const gateway = new FakeGateway();
    const sk = TEST_SECRET_KEYS.alice;
    const c = client(gateway, fakeSigner({ secretKey: sk }));
    const { settings } = await c.create({ subscription: subscription("r") });
    for (const bad of [
      list(TEST_SECRET_KEYS.bob, 3, 1),
      list(sk, 1, 1),
      tamperedEvent(list(sk, 3, 1)),
    ]) {
      await expect(c.updateLists(settings.id, [bad])).rejects.toMatchObject({ status: 400 });
    }
    expect(gateway.lists(settings.id)).toEqual([]);
    const again = await c.create({ subscription: subscription("r"), lists: [list(sk, 3, 5)] });
    expect(again.created).toBe(false);
    expect(gateway.lists(settings.id)).toEqual([]);
    // Checked before the re-create is found, as the gateway does.
    await expect(
      c.create({ subscription: subscription("r"), lists: [list(TEST_SECRET_KEYS.bob, 3, 5)] }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("checks preferences against the metadata like the gateway (400 preference)", async () => {
    const gateway = new FakeGateway();
    const c = client(gateway, fakeSigner({ secretKey: TEST_SECRET_KEYS.alice }));
    await expect(
      c.create({ subscription: subscription("p"), preferences: { from: { zap: "follows" } } }),
    ).rejects.toMatchObject({ status: 400, code: "preference" });
    const { settings } = await c.create({ subscription: subscription("p") });
    await expect(
      c.change(settings.id, { preferences: { categories: ["zap"] } }, 2),
    ).rejects.toMatchObject({ status: 400, code: "preference" });
  });
});
