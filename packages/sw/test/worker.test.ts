import { samplePayloads, TEST_PUBKEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import {
  activationKey,
  installNostrPush,
  MESSAGE_CLICK,
  MESSAGE_SYNC,
  MemoryRecordStore,
  type NotificationRouting,
  type RoutingRecord,
  SELECTED_KEY,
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
    expect(scope.shown[0]?.options.body).toContain("renewed");
  });

  it("still shows a notification when offline (cold worker)", async () => {
    await store.putRecord(record());
    scope.responder = () => {
      throw new TypeError("network down");
    };
    await scope.dispatch("push", pushData(samplePayloads.expiring));
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.options.body).toContain("expire soon");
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
    expect(win.focused).toBe(1);
    expect(win.messages[0]).toMatchObject({
      type: MESSAGE_CLICK,
      notification: { to, id: "d".repeat(64) },
    });
  });

  it("opens a window when none is open", async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    await scope.dispatch("notificationclick", {
      notification: { data: scope.shown[0]?.options.data, close: () => {} },
    });
    expect(scope.opened[0]).toBe(
      `https://app.example.com/?nostr-push-to=${to}&nostr-push-event=${"d".repeat(64)}`,
    );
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
