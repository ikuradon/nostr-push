import {
  PREVIEW_CASES,
  samplePayloads,
  TEST_PUBKEYS,
  TEST_REFERENCES,
} from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import {
  activationKey,
  DEFAULT_TEXTS,
  installNostrPush,
  MESSAGE_CLICK,
  MESSAGE_SYNC,
  MemoryRecordStore,
  type NotificationRouting,
  type RecordStore,
  type RoutingRecord,
  SELECTED_KEY,
  TAP_PARAM,
  tapKey,
} from "../src/index.ts";
import { FakeClient, FakeScope, fakeSubscription, json, pushData } from "./harness.ts";

const API = "https://push.example.com/v1";
const ORIGIN = "https://push.example.com";
const NOW = 1764720000;
const sub = samplePayloads.event?.sub as string;
const to = TEST_PUBKEYS.alice;

const record = (over: Partial<RoutingRecord> = {}): RoutingRecord => ({
  gateway: API,
  sub,
  to,
  token: "token-alice-0000000000000000",
  retired: false,
  createdAt: NOW - 3600,
  lastRenewAt: NOW - 3600,
  ...over,
});

let scope: FakeScope;
let store: MemoryRecordStore;

beforeEach(async () => {
  scope = new FakeScope();
  store = new MemoryRecordStore();
  await store.setValue(SELECTED_KEY, { api: API, origin: ORIGIN });
  installNostrPush(scope, { store, now: () => NOW });
});

const routingOf = (i = 0) =>
  (scope.shown[i]?.options.data as { nostrPush?: NotificationRouting } | undefined)?.nostrPush;

describe("push", () => {
  it("shows an event notification with preview for a matching record", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.title).toBe("New reply");
    expect(scope.shown[0]?.options.body).toBe("Thanks, that fixed it!");
    expect(scope.shown[0]?.options.tag).toMatch(/^np-[0-9a-f]{32}$/);
    const r = routingOf();
    expect(r).toMatchObject({
      gateway: ORIGIN,
      sub,
      to,
      type: "event",
      kind: 1,
      category: "reply",
    });
    expect(JSON.stringify(scope.shown[0]?.options.data)).not.toContain("Thanks");
    expect(scope.calls).toHaveLength(0);
  });

  it("shows a raw preview, as another gateway may send it, as one readable line", async () => {
    await store.putRecord(record());
    const shown = async (preview: string) => {
      await scope.dispatch("push", pushData({ ...samplePayloads.event, preview }));
      return scope.shown.at(-1)?.options.body;
    };
    expect(await shown(`${TEST_REFERENCES.npub}\n\nthank \u202eyou`)).toBe("@npub1lyc… thank you");
    expect(await shown("\u202e\n")).toBe("Open the app to see it.");
    // What this gateway sends is shown as it is.
    for (const c of PREVIEW_CASES) {
      if (c.preview !== undefined) {
        expect(await shown(c.preview)).toBe(c.preview);
      }
    }
  });

  it("shows generic text and uses no token without a matching record", async () => {
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(scope.shown[0]?.title).toBe("New notification");
    expect(scope.shown[0]?.options.body).toBe("Open the app to see it.");
    expect(scope.calls).toHaveLength(0);
  });

  it("does not match a record for another account (to)", async () => {
    await store.putRecord(record({ to: TEST_PUBKEYS.bob }));
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(scope.shown[0]?.title).toBe("New notification");
    expect(scope.calls).toHaveLength(0);
  });

  it("gives two accounts on one device distinct tags for the same event", async () => {
    await store.putRecord(record());
    await store.putRecord(record({ to: TEST_PUBKEYS.bob }));
    await scope.dispatch("push", pushData(samplePayloads.event));
    await scope.dispatch("push", pushData({ ...samplePayloads.event, to: TEST_PUBKEYS.bob }));
    expect(scope.shown[0]?.options.tag).not.toBe(scope.shown[1]?.options.tag);
  });

  it("deletes a retired subscription with its own token and shows generic text", async () => {
    await store.putRecord(record({ retired: true, token: "retired-token" }));
    scope.responder = () => new Response(null, { status: 204 });
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(scope.shown[0]?.title).toBe("New notification");
    expect(scope.calls).toEqual([
      expect.objectContaining({
        method: "DELETE",
        url: `${API}/subscriptions/${sub}`,
        headers: expect.objectContaining({ authorization: "Bearer retired-token" }),
      }),
    ]);
    expect(await store.getRecord(API, sub, to)).toBeUndefined();
  });

  it("posts activation codes with the record's token", async () => {
    await store.putRecord(record());
    scope.responder = () => new Response(null, { status: 204 });
    await scope.dispatch("push", pushData(samplePayloads.activation));
    expect(scope.calls[0]).toMatchObject({
      method: "POST",
      url: `${API}/subscriptions/${sub}/activate`,
      body: { code: "Zm9vYmFyYmF6" },
    });
    expect(scope.shown[0]?.title).toBe("Notifications enabled");
  });

  it("keeps an activation code that beats the create response", async () => {
    await scope.dispatch("push", pushData(samplePayloads.activation));
    expect(scope.calls).toHaveLength(0);
    expect(await store.getValue(activationKey(API, sub, to))).toMatchObject({
      code: "Zm9vYmFyYmF6",
      sub,
      to,
    });
    expect(scope.shown).toHaveLength(1);
  });

  it("renews on an expiring push", async () => {
    await store.putRecord(record());
    scope.responder = (c) =>
      c.url.endsWith("/renew") ? json(200, { expires_at: NOW + 2592000 }) : json(500);
    await scope.dispatch("push", pushData(samplePayloads.expiring));
    expect(scope.calls).toHaveLength(1);
    expect(scope.calls[0]).toMatchObject({
      method: "POST",
      url: `${API}/subscriptions/${sub}/renew`,
    });
    expect((await store.getRecord(API, sub, to))?.expiresAt).toBe(NOW + 2592000);
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.options.body).toBe(DEFAULT_TEXTS.expiringBody);
  });

  it("still shows a notification when offline (cold worker)", async () => {
    await store.putRecord(record());
    scope.responder = () => {
      throw new TypeError("network down");
    };
    await scope.dispatch("push", pushData(samplePayloads.expiring));
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.options.body).toBe(DEFAULT_TEXTS.expiringBody);
  });

  it("asks open windows to sync on a wake-only push", async () => {
    await store.putRecord(record());
    const win = new FakeClient("https://app.example.com/");
    scope.windows.push(win);
    await scope.dispatch("push", pushData(samplePayloads.wake));
    expect(scope.shown[0]?.title).toBe("New notifications");
    expect(scope.shown[0]?.options.body).toBe("4 new notifications");
    expect(win.messages).toContainEqual({ type: MESSAGE_SYNC, to });
  });

  it("shows test pushes", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.test));
    expect(scope.shown[0]?.title).toBe("Test notification");
  });

  it("falls back to generic text for unknown versions, bad JSON and unknown categories", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData({ ...samplePayloads.event, v: 2 }));
    await scope.dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("bad");
        },
        text: () => "{",
      },
    });
    await scope.dispatch("push", { data: null });
    await scope.dispatch("push", pushData({ ...samplePayloads.event, category: "poll" }));
    expect(scope.shown.map((s) => s.title)).toEqual([
      "New notification",
      "New notification",
      "New notification",
      "New notification",
    ]);
  });

  it("renews the current subscription at most once a day from push traffic", async () => {
    await store.putRecord(record({ lastRenewAt: NOW - 90000 }));
    scope.responder = () => json(200, { expires_at: NOW + 1000 });
    await scope.dispatch("push", pushData(samplePayloads.event));
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(scope.calls.filter((c) => c.url.endsWith("/renew"))).toHaveLength(1);
  });
});

describe("notificationclick", () => {
  it("focuses an open window and routes to the account", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    const win = new FakeClient("https://app.example.com/");
    scope.windows.push(win);
    let closed = false;
    await scope.dispatch("notificationclick", {
      notification: { data: scope.shown[0]?.options.data, close: () => (closed = true) },
    });
    expect(closed).toBe(true);
    expect(win.focusCount).toBe(1);
    expect(win.messages[0]).toMatchObject({
      type: MESSAGE_CLICK,
      notification: { to, id: "d".repeat(64) },
    });
  });

  it("opens a window with an opaque tap id and keeps the full routing for the cold start", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    await scope.dispatch("notificationclick", {
      notification: { data: scope.shown[0]?.options.data, close: () => {} },
    });
    const url = new URL(scope.opened[0] ?? "");
    expect(url.search).toBe("");
    expect(url.href).not.toContain(to);
    const tap = new URLSearchParams(url.hash.slice(1)).get(TAP_PARAM) ?? "";
    expect(tap).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await store.getValue(tapKey(tap))).toMatchObject({
      gateway: ORIGIN,
      api: API,
      sub,
      to,
      type: "event",
      id: "d".repeat(64),
      kind: 1,
      category: "reply",
      shownAt: NOW,
    });
  });

  it("prefers the focused window", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    const a = new FakeClient("https://app.example.com/a");
    const b = new FakeClient("https://app.example.com/b");
    b.focused = true;
    scope.windows.push(a, b);
    await scope.dispatch("notificationclick", {
      notification: { data: scope.shown[0]?.options.data, close: () => {} },
    });
    expect(b.focusCount).toBe(1);
    expect(a.focusCount).toBe(0);
  });
});

describe("pushsubscriptionchange", () => {
  it("replaces the endpoint with each current record's token", async () => {
    await store.putRecord(record());
    await store.putRecord(record({ to: TEST_PUBKEYS.bob, token: "bob-token" }));
    await store.putRecord(record({ sub: "retired-sub", retired: true }));
    scope.responder = () => json(200, { status: "active", expires_at: NOW + 1000 });
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription("https://web.push.apple.com/new"),
    });
    const puts = scope.calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[0]?.body).toMatchObject({
      endpoint: "https://web.push.apple.com/new",
      keys: { p256dh: expect.any(String), auth: expect.any(String) },
      vapid_public_key: expect.any(String),
    });
    expect(new Set(puts.map((p) => p.headers.authorization))).toEqual(
      new Set(["Bearer token-alice-0000000000000000", "Bearer bob-token"]),
    );
    expect((await store.getRecord(API, sub, to))?.endpointNeedsUpdate).toBe(false);
  });

  it("resubscribes when the browser gives no new subscription and flags origin changes", async () => {
    await store.putRecord(record());
    scope.nextSubscription = fakeSubscription("https://fcm.googleapis.com/fcm/send/x");
    scope.responder = () => json(401, { error: "origin_change_requires_nip98" });
    await scope.dispatch("pushsubscriptionchange", {
      oldSubscription: fakeSubscription("https://web.push.apple.com/old"),
    });
    expect(scope.calls).toHaveLength(1);
    expect((await store.getRecord(API, sub, to))?.endpointNeedsUpdate).toBe(true);
  });
});

describe("bounded work: the notification never waits on the network", () => {
  const never = () => new Promise<Response>(() => {});
  let slow: FakeScope;

  const install = (st: RecordStore = store) => {
    slow = new FakeScope();
    installNostrPush(slow, { store: st, now: () => NOW, networkTimeoutMs: 50, storeTimeoutMs: 50 });
    slow.responder = never;
  };

  const shownWhilePending = async (payload: unknown) => {
    const done = slow.start("push", pushData(payload));
    // The fetch never settles; the notification must already be visible.
    for (let i = 0; i < 20 && slow.shown.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(slow.shown).toHaveLength(1);
    expect(slow.calls.length).toBeGreaterThan(0);
    await done; // ...and the handler still finishes (bounded).
  };

  it("activation", async () => {
    await store.putRecord(record());
    install();
    await shownWhilePending(samplePayloads.activation);
    expect(slow.shown[0]?.title).toBe("Notifications enabled");
    // The code is kept for the page to retry.
    expect(await store.getValue(activationKey(API, sub, to))).toMatchObject({
      code: "Zm9vYmFyYmF6",
    });
  });

  it("expiring", async () => {
    await store.putRecord(record());
    install();
    await shownWhilePending(samplePayloads.expiring);
    expect((await store.getRecord(API, sub, to))?.expiresAt).toBeUndefined();
  });

  it("an event push with a renew due", async () => {
    await store.putRecord(record({ lastRenewAt: NOW - 90000 }));
    install();
    await shownWhilePending(samplePayloads.event);
    expect(slow.shown[0]?.options.body).toBe("Thanks, that fixed it!");
  });

  it("a retired record's delete", async () => {
    await store.putRecord(record({ retired: true }));
    install();
    await shownWhilePending(samplePayloads.event);
    expect(slow.shown[0]?.title).toBe("New notification");
  });

  it("a stalled IndexedDB lookup shows generic text", async () => {
    const stuck: RecordStore = new Proxy(store, {
      get: (t, k) => (k === "getValue" ? () => new Promise(() => {}) : Reflect.get(t, k)),
    });
    install(stuck);
    await slow.dispatch("push", pushData(samplePayloads.event));
    expect(slow.shown).toHaveLength(1);
    expect(slow.shown[0]?.title).toBe("New notification");
    expect(slow.calls).toHaveLength(0);
  });
});

describe("conditional record writes", () => {
  it("a renew does not overwrite a token rotated meanwhile", async () => {
    await store.putRecord(record());
    scope.responder = async () => {
      await store.putRecord(record({ token: "rotated-token" }));
      return json(200, { expires_at: NOW + 1000 });
    };
    await scope.dispatch("push", pushData(samplePayloads.expiring));
    const r = await store.getRecord(API, sub, to);
    expect(r?.token).toBe("rotated-token");
    expect(r?.expiresAt).toBeUndefined();
  });

  it("a renew does not undo a retirement made meanwhile", async () => {
    await store.putRecord(record());
    scope.responder = async () => {
      await store.putRecord(record({ retired: true }));
      return json(200, { expires_at: NOW + 1000 });
    };
    await scope.dispatch("push", pushData(samplePayloads.expiring));
    expect((await store.getRecord(API, sub, to))?.retired).toBe(true);
  });

  it("an endpoint replacement does not overwrite a rotated token", async () => {
    await store.putRecord(record());
    scope.responder = async () => {
      await store.putRecord(record({ token: "rotated-token" }));
      return json(500);
    };
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription("https://web.push.apple.com/new"),
    });
    const r = await store.getRecord(API, sub, to);
    expect(r?.token).toBe("rotated-token");
    expect(r?.endpointNeedsUpdate).toBeUndefined();
  });
});

describe("after a gateway switch", () => {
  it("never uses the token of a record of another gateway (Routing)", async () => {
    const OLD = "https://old.example.com/v1";
    await store.putRecord(record({ gateway: OLD, retired: true, token: "old-token" }));
    await store.putRecord(record({ gateway: OLD, sub: "other", token: "old-live-token" }));
    scope.responder = () => new Response(null, { status: 204 });
    await scope.dispatch("push", pushData(samplePayloads.event));
    await scope.dispatch("push", pushData(samplePayloads.activation));
    expect(scope.calls).toHaveLength(0);
    // The record stays for the page's retryRetiredDeletes.
    expect(await store.getRecord(OLD, sub, to)).toBeDefined();
    expect(scope.shown.map((n) => n.title)).toEqual(["New notification", "New notification"]);
  });
});

/** A proxy whose methods run on the real store (its private fields need `this` = store). */
const bound = (t: RecordStore, k: string | symbol) => {
  const v = Reflect.get(t, k);
  return typeof v === "function" ? v.bind(t) : v;
};

describe("review round 2: races", () => {
  it("activates when the page saves the record between the lookup and the code write", async () => {
    let lookups = 0;
    const racing: RecordStore = new Proxy(store, {
      get: (t, k) =>
        k === "getRecord"
          ? async (g: string, s2: string, t2: string) => {
              lookups++;
              const r = await t.getRecord(g, s2, t2);
              if (lookups === 1) {
                // The page's create returns now: record saved, its code scan finds nothing.
                await t.putRecord(record());
                expect(await t.listValues("activation\n")).toHaveLength(0);
              }
              return r;
            }
          : bound(t, k),
    });
    const sc = new FakeScope();
    installNostrPush(sc, { store: racing, now: () => NOW });
    sc.responder = () => new Response(null, { status: 204 });
    await sc.dispatch("push", pushData(samplePayloads.activation));
    expect(sc.calls).toMatchObject([
      {
        method: "POST",
        url: `${API}/subscriptions/${sub}/activate`,
        body: { code: "Zm9vYmFyYmF6" },
      },
    ]);
    expect(await store.getValue(activationKey(API, sub, to))).toBeUndefined();
  });

  it("keeps the code when that late activation fails", async () => {
    let first = true;
    const racing: RecordStore = new Proxy(store, {
      get: (t, k) =>
        k === "getRecord"
          ? async (g: string, s2: string, t2: string) => {
              const r = await t.getRecord(g, s2, t2);
              if (first) {
                first = false;
                await t.putRecord(record());
              }
              return r;
            }
          : bound(t, k),
    });
    const sc = new FakeScope();
    installNostrPush(sc, { store: racing, now: () => NOW });
    await sc.dispatch("push", pushData(samplePayloads.activation));
    expect(sc.calls).toHaveLength(1);
    expect(await store.getValue(activationKey(API, sub, to))).toMatchObject({
      code: "Zm9vYmFyYmF6",
    });
  });

  it("commits the cold-tap record before the notification is shown", async () => {
    await store.putRecord(record());
    const sc = new FakeScope();
    let atShow: Promise<unknown> | undefined;
    const original = sc.registration.showNotification;
    sc.registration.showNotification = (title, options) => {
      const tap = (options?.data as { nostrPush?: NotificationRouting } | undefined)?.nostrPush
        ?.tap;
      atShow = store.getValue(tapKey(tap ?? "missing"));
      return original(title, options);
    };
    installNostrPush(sc, { store, now: () => NOW });
    await sc.dispatch("push", pushData(samplePayloads.event));
    expect(await atShow).toMatchObject({ sub, to, type: "event", shownAt: NOW });
  });

  it("shows without a tap id when the tap write stalls", async () => {
    await store.putRecord(record());
    const stalled: RecordStore = new Proxy(store, {
      get: (t, k) =>
        k === "setValue"
          ? (key: string, v: unknown) =>
              key.startsWith("tap\n") ? new Promise(() => {}) : t.setValue(key, v)
          : bound(t, k),
    });
    const sc = new FakeScope();
    installNostrPush(sc, { store: stalled, now: () => NOW, storeTimeoutMs: 30 });
    await sc.dispatch("push", pushData(samplePayloads.event));
    const r = (sc.shown[0]?.options.data as { nostrPush?: NotificationRouting } | undefined)
      ?.nostrPush;
    expect(sc.shown[0]?.title).toBe("New reply");
    expect(r?.tap).toBeUndefined();
    await sc.dispatch("notificationclick", {
      notification: { data: sc.shown[0]?.options.data, close: () => {} },
    });
    // A cold tap then opens the app without a tap id (the app syncs instead).
    expect(new URL(sc.opened[0] ?? "").hash).toBe("");
  });

  it("prunes expired tap records on later pushes", async () => {
    await store.putRecord(record());
    await store.setValue(tapKey("old"), { shownAt: NOW - 8 * 86400 });
    await store.setValue(tapKey("recent"), { shownAt: NOW - 86400 });
    await scope.dispatch("push", pushData(samplePayloads.event));
    expect(await store.getValue(tapKey("old"))).toBeUndefined();
    expect(await store.getValue(tapKey("recent"))).toBeDefined();
  });
});
