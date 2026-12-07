/** Issue #12: endpoint_exists, warm-tap cleanup and JSON notification texts. */
import { samplePayloads, TEST_PUBKEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TEXTS,
  installNostrPush,
  MemoryRecordStore,
  type NotificationTexts,
  type RoutingRecord,
  resolveTexts,
  SELECTED_KEY,
  tapKey,
  wakeBodyText,
} from "../src/index.ts";
import { FakeClient, FakeScope, fakeSubscription, json, pushData } from "./harness.ts";

const API = "https://push.example.com/v1";
const ORIGIN = "https://push.example.com";
const NOW = 1764720000;
const sub = samplePayloads.event?.sub as string;
const to = TEST_PUBKEYS.alice;
const NEW_ENDPOINT = "https://web.push.apple.com/new";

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

const install = (texts?: Partial<NotificationTexts>) => {
  scope = new FakeScope();
  installNostrPush(scope, { store, now: () => NOW, ...(texts ? { texts } : {}) });
};

beforeEach(async () => {
  store = new MemoryRecordStore();
  await store.setValue(SELECTED_KEY, { api: API, origin: ORIGIN });
  install();
});

describe("pushsubscriptionchange: 409 endpoint_exists", () => {
  const older = () => record({ sub: "older", token: "older-token", createdAt: NOW - 7200 });
  const newer = () => record({ sub: "newer", token: "newer-token", createdAt: NOW - 60 });

  /** The gateway gives the new endpoint to the first PUT; later PUTs meet endpoint_exists. */
  const gateway = (deleteStatus = 204) => {
    let holder: string | undefined;
    scope.responder = (c) => {
      const id = /subscriptions\/([^/]+)/.exec(c.url)?.[1];
      if (c.method === "PUT") {
        if (holder && holder !== id) {
          return json(409, { error: "endpoint_exists", id: holder });
        }
        holder = id;
        return json(200, { status: "active", expires_at: NOW + 1000 });
      }
      if (c.method === "DELETE") {
        return new Response(null, { status: deleteStatus });
      }
      return json(500);
    };
  };

  it("replaces the newest record first and deletes the older one with its own token", async () => {
    await store.putRecord(older());
    await store.putRecord(newer());
    gateway();
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect(scope.calls.map((c) => [c.method, c.headers.authorization])).toEqual([
      ["PUT", "Bearer newer-token"],
      ["PUT", "Bearer older-token"],
      ["DELETE", "Bearer older-token"],
    ]);
    expect(await store.getRecord(API, "older", to)).toBeUndefined();
    const kept = await store.getRecord(API, "newer", to);
    expect(kept).toMatchObject({ endpointNeedsUpdate: false, endpoint: NEW_ENDPOINT });
    expect(kept?.vapidPublicKey).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("retires the older record when its delete fails", async () => {
    await store.putRecord(older());
    await store.putRecord(newer());
    gateway(500);
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect((await store.getRecord(API, "older", to))?.retired).toBe(true);
    expect((await store.getRecord(API, "newer", to))?.retired).toBe(false);
  });

  it("keeps and flags a record when the other subscription is not known locally", async () => {
    await store.putRecord(record());
    scope.responder = () => json(409, { error: "endpoint_exists", id: "unknown-sub" });
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect(scope.calls.map((c) => c.method)).toEqual(["PUT"]);
    expect(await store.getRecord(API, sub, to)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
  });

  it("does not take another account's record as the other subscription", async () => {
    await store.putRecord(record());
    await store.putRecord(record({ sub: "bob-sub", to: TEST_PUBKEYS.bob, createdAt: NOW - 9000 }));
    scope.responder = (c) =>
      c.url.includes(`/${sub}/`)
        ? json(409, { error: "endpoint_exists", id: "bob-sub" })
        : json(200, { status: "active", expires_at: NOW + 1000 });
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect(scope.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect((await store.getRecord(API, sub, to))?.endpointNeedsUpdate).toBe(true);
  });
});

describe("notificationclick: warm tap", () => {
  const tapped = async () => {
    await store.putRecord(record());
    await scope.dispatch("push", pushData(samplePayloads.event));
    const data = scope.shown[0]?.options.data as { nostrPush: { tap: string } };
    expect(await store.getValue(tapKey(data.nostrPush.tap))).toBeDefined();
    return data;
  };

  it("deletes the stored tap record after posting and focusing", async () => {
    const data = await tapped();
    const order: string[] = [];
    const win = new FakeClient("https://app.example.com/");
    win.postMessage = () => {
      order.push("post");
    };
    win.focus = async () => {
      order.push("focus");
      expect(await store.getValue(tapKey(data.nostrPush.tap))).toBeDefined();
      return win;
    };
    scope.windows.push(win);
    await scope.dispatch("notificationclick", { notification: { data, close: () => {} } });
    expect(order).toEqual(["post", "focus"]);
    expect(await store.getValue(tapKey(data.nostrPush.tap))).toBeUndefined();
    expect(scope.opened).toEqual([]);
  });

  it("deletes it even when focus rejects", async () => {
    const data = await tapped();
    const win = new FakeClient("https://app.example.com/");
    win.focus = () => Promise.reject(new Error("not allowed"));
    scope.windows.push(win);
    await scope.dispatch("notificationclick", { notification: { data, close: () => {} } });
    expect(await store.getValue(tapKey(data.nostrPush.tap))).toBeUndefined();
  });

  it("keeps it for a cold tap", async () => {
    const data = await tapped();
    await scope.dispatch("notificationclick", { notification: { data, close: () => {} } });
    expect(await store.getValue(tapKey(data.nostrPush.tap))).toBeDefined();
  });
});

describe("notification texts from JSON", () => {
  const wake = (count?: number) =>
    pushData({
      ...samplePayloads.wake,
      ...(count === undefined ? { count: undefined } : { count }),
    });

  it("defaults keep the previous output", () => {
    expect(wakeBodyText(DEFAULT_TEXTS, undefined)).toBe("Open the app to see them.");
    expect(wakeBodyText(DEFAULT_TEXTS, 1)).toBe("Open the app to see them.");
    expect(wakeBodyText(DEFAULT_TEXTS, 4)).toBe("4 new notifications");
  });

  it("renders string texts loaded with JSON.parse", async () => {
    install(JSON.parse('{"wakeBody":"アプリを開いてください","wakeBodyCount":"新着 {count} 件"}'));
    await store.putRecord(record());
    await scope.dispatch("push", wake(3));
    await scope.dispatch("push", wake());
    expect(scope.shown.map((s) => s.options.body)).toEqual(["新着 3 件", "アプリを開いてください"]);
  });

  it("an overridden wakeBody alone is used for every count", async () => {
    install({ wakeBody: "Öffne die App." });
    await store.putRecord(record());
    await scope.dispatch("push", wake(5));
    expect(scope.shown[0]?.options.body).toBe("Öffne die App.");
    expect(resolveTexts({ wakeBody: "x" }).wakeBodyCount).toBeUndefined();
  });

  it("a function wakeBody still works", async () => {
    install({ wakeBody: (n) => `n=${n}`, wakeBodyCount: "ignored {count}" });
    await store.putRecord(record());
    await scope.dispatch("push", wake(2));
    expect(scope.shown[0]?.options.body).toBe("n=2");
  });
});

describe("pushsubscriptionchange: endpoint_exists needs a live peer", () => {
  it("keeps the older record when the newer (peer) one is gone at the gateway", async () => {
    await store.putRecord(record({ sub: "older", token: "older-token", createdAt: NOW - 7200 }));
    await store.putRecord(record({ sub: "newer", token: "newer-token", createdAt: NOW - 60 }));
    scope.responder = (c) =>
      c.url.includes("/newer/")
        ? json(404, { error: "not_found" })
        : json(409, { error: "endpoint_exists", id: "newer" });
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect(scope.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(await store.getRecord(API, "older", to)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
    expect((await store.getRecord(API, "newer", to))?.endpointNeedsUpdate).toBe(true);
  });

  it("drops the record once the peer takes the endpoint with its own token", async () => {
    await store.putRecord(record({ sub: "older", token: "older-token", createdAt: NOW - 60 }));
    await store.putRecord(record({ sub: "peer", token: "peer-token", createdAt: NOW - 7200 }));
    scope.responder = (c) => {
      if (c.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return c.url.includes("/peer/")
        ? json(200, { status: "active", expires_at: NOW + 1000 })
        : json(409, { error: "endpoint_exists", id: "peer" });
    };
    await scope.dispatch("pushsubscriptionchange", {
      newSubscription: fakeSubscription(NEW_ENDPOINT),
    });
    expect(scope.calls.map((c) => [c.method, c.headers.authorization])).toEqual([
      ["PUT", "Bearer older-token"],
      ["PUT", "Bearer peer-token"],
      ["DELETE", "Bearer older-token"],
    ]);
    expect(await store.getRecord(API, "older", to)).toBeUndefined();
    expect(await store.getRecord(API, "peer", to)).toMatchObject({
      endpoint: NEW_ENDPOINT,
      endpointNeedsUpdate: false,
    });
  });
});
