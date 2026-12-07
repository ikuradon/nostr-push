/** Operations stay on the gateway they started with (review r1: M1, M3, m2). */

import {
  createTestPush,
  FakeGateway,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A second gateway with its own VAPID key. */
const otherGateway = () => {
  const g = new FakeGateway("https://other.example.com");
  const k = new Uint8Array(65).fill(7);
  k[0] = 4;
  g.meta.vapid_public_key = Buffer.from(k).toString("base64url");
  return g;
};

/** Routes requests to `b` by origin, everything else to `a`. */
const fetchBoth =
  (a: FakeGateway, b: FakeGateway): typeof fetch =>
  (input, init) =>
    String(input).startsWith(b.origin) ? b.fetch(input, init) : a.fetch(input, init);

const started = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

describe("gatewayInUse before subscribe (M1)", () => {
  it("enable before the first read with another configured gateway keeps the device's subscription", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const before = t.pushManager.subscription?.endpoint;
    const other = otherGateway();
    // A new page configured with gateway B, enabling before start() read anything.
    const t2 = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
      configuredGateway: other.origin,
      options: { platform: { fetch: fetchBoth(t.gateway, other) } },
    });
    await t2.push.setAccount(t.signer.pubkey);
    await t2.push.enable();
    expect(t.pushManager.subscription?.endpoint).toBe(before);
    expect(t.pushManager.unsubscribes).toBe(0);
    expect(other.seen.filter((s) => s.method === "POST")).toHaveLength(0);
  });

  it("a tab that loaded B while another tab enabled at A is refused without touching the subscription", async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const tab1 = await started({
      gateway: gw,
      configuredGateway: null,
      options: { platform: { fetch: fetchBoth(gw, other) } },
    });
    expect((await tab1.push.setGateway(other.origin)).ok).toBe(true);
    const tab2 = await started({
      gateway: gw,
      store: tab1.store,
      signer: tab1.signer,
      pushManager: tab1.pushManager,
      locks: tab1.locks,
      channels: tab1.channels,
    });
    expect((await tab2.push.enable()).ok).toBe(true);
    const before = tab1.pushManager.subscription?.endpoint;
    const subscribes = tab1.pushManager.subscribes;
    expect(await tab1.push.enable()).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "gatewayInUse",
    });
    expect(tab1.pushManager.subscription?.endpoint).toBe(before);
    expect(tab1.pushManager.subscribes).toBe(subscribes);
    expect(tab1.pushManager.unsubscribes).toBe(0);
    expect(other.bodies("POST", CREATE)).toHaveLength(0);
  });

  it("a record at another gateway that appears while enable waits for the lock is refused under the lock", async () => {
    const t = await started();
    let release = () => {};
    void t.locks.request(
      "nostr-push",
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const enabling = t.push.enable();
    await tick();
    // Another gateway's registration lands meanwhile (e.g. an L1 app in another tab).
    await t.store.putRecord({
      gateway: "https://other.example.com/v1",
      sub: "s-other",
      to: fakeSigner().pubkey,
      token: "t",
      createdAt: 1,
      retired: false,
    });
    release();
    expect(await enabling).toMatchObject({ ok: false, reason: "refused", detail: "gatewayInUse" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
  });
});

describe("pinned gateway (M3)", () => {
  /** enable({dm}) at A whose signer check waits until `release`. */
  const slowEnable = async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const signer = fakeSigner();
    let release = () => {};
    let held = false;
    const slow = {
      getPublicKey: async () => {
        if (!held) {
          held = true;
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return signer.pubkey;
      },
      signEvent: signer.signEvent,
    };
    const t = await started({
      gateway: gw,
      signer,
      configuredGateway: null,
      options: { signer: slow, platform: { fetch: fetchBoth(gw, other) } },
    });
    expect((await t.push.setGateway(gw.origin)).ok).toBe(true);
    const enabling = t.push.enable({ categories: ["reply"], dm: t.push.createDmConsent() });
    await tick();
    return { t, gw, other, enabling, release: () => release() };
  };

  it("setGateway(B) while enable(A, dm) waits for the signer: cancelled, nothing created anywhere", async () => {
    const { t, gw, other, enabling, release } = await slowEnable();
    expect((await t.push.setGateway(other.origin)).ok).toBe(true);
    release();
    expect(await enabling).toMatchObject({
      ok: false,
      reason: "cancelled",
      detail: "gatewayChanged",
    });
    expect(gw.bodies("POST", CREATE)).toHaveLength(0);
    expect(other.bodies("POST", CREATE)).toHaveLength(0);
    expect(await t.store.listRecords()).toHaveLength(0);
    const stored = await t.store.getValue<{ device: { gateway?: string } }>(STATE_KEY);
    expect(stored?.device.gateway).toBeUndefined();
    expect(t.pushManager.subscription).toBeNull();
  });

  it("clearGateway() while enable waits: cancelled and the subscription is dropped", async () => {
    const { t, gw, enabling, release } = await slowEnable();
    t.push.clearGateway();
    release();
    expect(await enabling).toMatchObject({ ok: false, reason: "cancelled" });
    expect(gw.bodies("POST", CREATE)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
  });

  it("a refused setGateway never shows the other gateway, not even for a moment", async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const t = await started({
      gateway: gw,
      options: { platform: { fetch: fetchBoth(gw, other) } },
    });
    expect((await t.push.enable()).ok).toBe(true);
    const seen: (string | undefined)[] = [];
    t.push.subscribe((s) => seen.push(s.gateway?.origin));
    expect(await t.push.setGateway(other.origin)).toMatchObject({ detail: "gatewayInUse" });
    expect(seen).not.toContain(other.origin);
    expect(t.push.state.gateway?.origin).toBe(t.gateway.origin);
  });
});

describe("repair stays at the device gateway (m2)", () => {
  it("with another gateway loaded, repair is refused and no dm reaches it", async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const t = await started({
      gateway: gw,
      options: { platform: { fetch: fetchBoth(gw, other) } },
    });
    expect((await t.push.enable({ categories: ["reply"], dm: t.push.createDmConsent() })).ok).toBe(
      true,
    );
    for (const r of await t.store.listRecords()) {
      await t.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    expect((await t.push.setGateway(other.origin)).ok).toBe(true);
    expect(await t.push.repair()).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "gatewayInUse",
    });
    expect(other.bodies("POST", CREATE)).toHaveLength(0);
    const stored = await t.store.getValue<{ device: { gateway?: string } }>(STATE_KEY);
    expect(stored?.device.gateway).toBe(gw.origin);
  });
});
