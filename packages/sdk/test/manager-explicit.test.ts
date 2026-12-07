/** Only explicit user edits change the gateway's settings (review r1: M4, M5, m4, m8). */

import {
  createTestPush,
  FakeGateway,
  FakePushManager,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { MemoryRecordStore } from "@nostr-push/sw/store";
import { describe, expect, it } from "vitest";
import { NostrPushClient, subscribeWithKey } from "../src/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const ONE = /^\/v1\/subscriptions\/[^/]+$/;

const ready = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

const only = (t: TestPush) => {
  const [sub, ...rest] = t.gateway.subs.values();
  if (!sub || rest.length > 0) {
    throw new Error(`expected one subscription, got ${t.gateway.subs.size}`);
  }
  return sub;
};

const createdCategories = (t: TestPush) =>
  t.gateway
    .bodies("POST", CREATE)
    .map((b) => (b as { preferences?: { categories?: string[] } }).preferences?.categories);

describe("edits never invent categories (M4)", () => {
  for (const name of ["setDm(false)", "setDm(consent)"] as const) {
    it(`${name} while off, then enable(): the defaults are used`, async () => {
      const t = await ready({ options: { defaultCategories: ["reply", "mention"] } });
      const dm = name === "setDm(false)" ? false : t.push.createDmConsent();
      expect(await t.push.setDm(dm)).toEqual({ ok: true, value: null });
      expect(t.push.state.desired?.categories).toEqual(["reply", "mention"]);
      expect((await t.push.enable()).ok).toBe(true);
      expect(createdCategories(t)[0]).toEqual(
        name === "setDm(false)" ? ["reply", "mention"] : ["reply", "mention", "dm"],
      );
    });
  }

  it("a bootstrapped record without preferences: setDm(false) keeps the gateway's categories", async () => {
    const gateway = new FakeGateway();
    const signer = fakeSigner();
    const store = new MemoryRecordStore();
    const pushManager = new FakePushManager();
    const client = new NostrPushClient({
      gateway: gateway.origin,
      store,
      signer,
      fetch: gateway.fetch,
    });
    const meta = await client.metadata(true);
    const { subscription } = await subscribeWithKey(pushManager, meta.vapid_public_key);
    await client.create({ subscription, preferences: { categories: ["reply", "mention", "dm"] } });
    // A 0.1.0 record: no preferences known locally.
    const [r0] = await store.listRecords();
    const { preferences: _p, ...rest } = r0 as NonNullable<typeof r0>;
    await store.putRecord(rest);
    const t = await ready({ gateway, signer, store, pushManager });
    expect(t.push.state.status).toBe("on");
    expect((await t.push.setDm(false)).ok).toBe(true);
    expect(only(t).settings.preferences.categories).toEqual(["reply", "mention"]);
    expect(t.push.state.desired).toEqual({ categories: ["reply", "mention"], dm: false });
  });
});

describe("enable() without input while on sends nothing (M5)", () => {
  it("settings edited on another device are not reverted", async () => {
    const t = await ready();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const sub = only(t);
    sub.settings.preferences.categories = ["repost"];
    sub.settings.generation++;
    const patches = t.gateway.bodies("PATCH", ONE).length;
    const r = await t.push.enable();
    expect(r).toMatchObject({ ok: true, value: { id: sub.settings.id } });
    expect(t.gateway.bodies("PATCH", ONE)).toHaveLength(patches);
    expect(sub.settings.preferences.categories).toEqual(["repost"]);
    expect(t.push.state.attention).toBeNull();
  });

  it("a pending follow-up (b) is not applied by a second tap", async () => {
    const t = await ready();
    t.gateway.failNext("loseResponse", { method: "POST", path: CREATE });
    expect(await t.push.enable({ categories: ["reply"] })).toMatchObject({ reason: "retryLater" });
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect((await t.push.enable({ categories: ["reply", "mention"] })).ok).toBe(true);
    expect(t.push.state.attention).toBe("pending");
    const patches = t.gateway.bodies("PATCH").length;
    expect((await t.push.enable()).ok).toBe(true);
    expect(t.gateway.bodies("PATCH")).toHaveLength(patches);
    expect(t.push.state.attention).toBe("pending");
  });
});

describe("a 200 adoption with explicit input changes only those fields (m4)", () => {
  const adopted = async () => {
    const t = await ready();
    await t.push.setGateway(t.gateway.origin);
    const { subscription } = await subscribeWithKey(t.pushManager, t.gateway.meta.vapid_public_key);
    t.gateway.seed(t.signer.pubkey, subscription.endpoint, {
      generation: 2,
      preferences: {
        categories: ["repost", "dm"],
        from: "all",
        mutes: {},
        public_mute_list: true,
      },
    });
    return t;
  };

  it("enable({categories}) keeps the stored dm", async () => {
    const t = await adopted();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(only(t).settings.preferences.categories).toEqual(["reply", "dm"]);
    expect(t.push.state.desired).toEqual({ categories: ["reply"], dm: true });
  });

  it("enable({dm: false}) keeps the stored categories", async () => {
    const t = await adopted();
    expect((await t.push.enable({ dm: false })).ok).toBe(true);
    expect(only(t).settings.preferences.categories).toEqual(["repost"]);
    expect(t.push.state.desired).toEqual({ categories: ["repost"], dm: false });
  });
});

describe("enable while on with a new browser subscription (m8)", () => {
  it("moves the record to the new endpoint", async () => {
    const t = await ready();
    expect((await t.push.enable()).ok).toBe(true);
    // The browser dropped the subscription (e.g. the permission was reset); the user taps again.
    const pm = t.pushManager;
    const endpointNow = () => pm.subscription?.endpoint;
    pm.subscription = null;
    expect((await t.push.enable()).ok).toBe(true);
    expect(endpointNow()).toBeDefined();
    expect(only(t).endpoint).toBe(endpointNow());
    expect((await t.store.listRecords()).map((r) => r.endpoint)).toEqual([endpointNow()]);
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(1);
  });
});
