/** The SDK and the Service Worker module sharing one store, starting from an empty store. */

import { finalizeEvent, type Nip07Signer, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { activationKey, installNostrPush, type RecordStore } from "@nostr-push/sw";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeScope, pushData } from "../../sw/test/harness.ts";
import {
  checkTappedEvent,
  IndexedDbRecordStore,
  NostrPushClient,
  takeNotificationTap,
  tapIdFromHash,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

const alice: Nip07Signer = {
  getPublicKey: async () => TEST_PUBKEYS.alice,
  signEvent: async (t) => finalizeEvent(t, TEST_SECRET_KEYS.alice),
};
const API = "https://push.example.com/v1";
const endpoint = "https://web.push.apple.com/send/abc";

let gw: MockGateway;
let store: RecordStore;
let scope: FakeScope;

beforeEach(() => {
  gw = new MockGateway();
  store = new IndexedDbRecordStore({ indexedDB: new IDBFactory() });
  scope = new FakeScope();
  scope.responder = (c) =>
    gw.fetch(c.url, { method: c.method, headers: c.headers, body: JSON.stringify(c.body ?? {}) });
  installNostrPush(scope, { store, now: () => gw.now });
});

const client = (fetchFn: typeof fetch = gw.fetch) =>
  new NostrPushClient({
    gateway: gw.origin,
    store,
    signer: alice,
    fetch: fetchFn,
    now: () => gw.now,
  });

describe("first registration", () => {
  it("files an activation push that beats the create response and posts it afterwards", async () => {
    // The push arrives while POST /subscriptions is still in flight.
    const racing: typeof fetch = async (input, init) => {
      const res = await gw.fetch(input, init);
      if (init?.method === "POST" && String(input).endsWith("/v1/subscriptions")) {
        const sub = [...gw.subs.values()][0]?.settings.id;
        await scope.dispatch(
          "push",
          pushData({ v: 1, to: TEST_PUBKEYS.alice, sub, activation: "early-code-123" }),
        );
        expect(
          await store.getValue(activationKey(API, sub ?? "", TEST_PUBKEYS.alice)),
        ).toMatchObject({
          code: "early-code-123",
        });
      }
      return res;
    };
    const r = await client(racing).create({
      subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
      preferences: { categories: ["reply"] },
    });
    expect(scope.shown).toHaveLength(1);
    const activate = gw.seen.find((s) => s.path.endsWith("/activate"));
    expect(activate?.path).toBe(`/v1/subscriptions/${r.settings.id}/activate`);
    expect(activate?.body).toEqual({ code: "early-code-123" });
    expect(await store.listValues("activation\n")).toEqual([]);
  });
});

describe("cold tap", () => {
  const relay = "wss://relay.example.com/";

  const tapFor = async (event: NostrEvent, category: string) => {
    const c = client();
    const { settings } = await c.create({
      subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
      preferences: { categories: ["reply", "mention", "reaction"] },
    });
    await scope.dispatch(
      "push",
      pushData({
        v: 1,
        to: TEST_PUBKEYS.alice,
        sub: settings.id,
        id: event.id,
        kind: event.kind,
        category,
        relay: "wss://hint.example.net/",
      }),
    );
    await scope.dispatch("notificationclick", {
      notification: { data: scope.shown.at(-1)?.options.data, close: () => {} },
    });
    const id = tapIdFromHash(new URL(scope.opened[0] ?? "").hash);
    const tap = await takeNotificationTap(store, id ?? "", gw.now);
    expect(tap).toMatchObject({ api: API, sub: settings.id, to: TEST_PUBKEYS.alice, category });
    expect(await takeNotificationTap(store, id ?? "", gw.now)).toBeUndefined();
    return tap as NonNullable<typeof tap>;
  };

  const reply = finalizeEvent(
    { kind: 1, created_at: 1764720000, content: "hi", tags: [["p", TEST_PUBKEYS.alice]] },
    TEST_SECRET_KEYS.bob,
  );

  it("verifies the fetched event against the stored routing", async () => {
    const tap = await tapFor(reply, "reply");
    const approved = { fetchedFrom: relay, approvedRelays: ["wss://Relay.example.com"] };
    expect(checkTappedEvent(tap, reply, approved)).toEqual({ ok: true });
    // The hint relay is not an approved source.
    expect(
      checkTappedEvent(tap, reply, {
        fetchedFrom: "wss://hint.example.net/",
        approvedRelays: [relay],
      }),
    ).toEqual({ ok: false, reason: "relay" });
    expect(checkTappedEvent(tap, { ...reply, content: "tampered" }, approved)).toEqual({
      ok: false,
      reason: "signature",
    });
    const notForAlice = finalizeEvent(
      { kind: 1, created_at: 1764720000, content: "hi", tags: [["p", TEST_PUBKEYS.bob]] },
      TEST_SECRET_KEYS.carol,
    );
    expect(checkTappedEvent({ ...tap, id: notForAlice.id }, notForAlice, approved)).toEqual({
      ok: false,
      reason: "recipient",
    });
  });

  it("rejects a kind that does not belong to the notified category", async () => {
    const reaction = finalizeEvent(
      { kind: 7, created_at: 1764720000, content: "+", tags: [["p", TEST_PUBKEYS.alice]] },
      TEST_SECRET_KEYS.bob,
    );
    // Claimed "mention" for a reaction: category mismatch.
    const tap = await tapFor(reaction, "mention");
    expect(
      checkTappedEvent(tap, reaction, { fetchedFrom: relay, approvedRelays: [relay] }),
    ).toEqual({ ok: false, reason: "category" });
  });
});

describe("reconcile", () => {
  it("renews due subscriptions and repairs flagged endpoints", async () => {
    const c = client();
    const { settings } = await c.create({
      subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
    });
    const rec = await c.record(settings.id);
    await store.putRecord({
      ...(rec as NonNullable<typeof rec>),
      lastRenewAt: gw.now - 90000,
      endpointNeedsUpdate: true,
    });
    const out = await c.reconcile({
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/x",
        keys: { p256dh: "BAAA", auth: "AAAA" },
      },
    });
    expect(out).toEqual({
      renewed: [settings.id],
      repaired: [settings.id],
      failed: [],
      failures: [],
      removed: [],
      recreated: [],
    });
    expect((await c.record(settings.id))?.endpointNeedsUpdate).toBe(false);
  });

  it("a renew keeps a token rotated meanwhile", async () => {
    const rotating: typeof fetch = async (input, init) => {
      const res = await gw.fetch(input, init);
      if (String(input).endsWith("/renew")) {
        const r = (await store.listRecords())[0];
        if (r) {
          await store.putRecord({ ...r, token: "rotated" });
        }
      }
      return res;
    };
    const c = client(rotating);
    const { settings } = await c.create({
      subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
    });
    await c.renew(settings.id);
    expect((await c.record(settings.id))?.token).toBe("rotated");
  });
});
