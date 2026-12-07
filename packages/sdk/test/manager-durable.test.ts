/** A disable is finished whatever happens to the page, and never hides other accounts (review r1: M6, M7, m3). */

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
import { STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

const started = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

describe("an interrupted disable is finished by upkeep (M6)", () => {
  it("the page went away while disable waited for the lock: the next page's start() cleans up", async () => {
    const t = await started();
    expect((await t.push.enable()).ok).toBe(true);
    // Something else holds the lock; the user taps Disable, then the page is closed.
    void t.locks.request("nostr-push", () => new Promise<void>(() => {}));
    void t.push.disable();
    await tick();
    expect(t.push.state.status).toBe("off");
    expect(t.gateway.subs.size).toBe(1);
    // A new page (its own lock manager: the old page's queued request is gone).
    const t2 = await started({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
    });
    expect(t2.push.state.status).toBe("off");
    expect(t.gateway.subs.size).toBe(0);
    expect((await t.store.listRecords()).filter((r) => !r.retired)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
  });

  it("a disabled account's leftover record does not take another account's subscription", async () => {
    const t = await started();
    expect((await t.push.enable()).ok).toBe(true);
    const other = fakeSigner();
    const client = new NostrPushClient({
      gateway: t.gateway.origin,
      store: t.store,
      signer: other,
      fetch: t.gateway.fetch,
    });
    const meta = await client.metadata(true);
    const { subscription } = await subscribeWithKey(t.pushManager, meta.vapid_public_key);
    await client.create({ subscription });
    void t.locks.request("nostr-push", () => new Promise<void>(() => {}));
    void t.push.disable();
    await tick();
    const t2 = await started({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
    });
    await idle(t2.push);
    // Only the disabled account's subscription went; the other account keeps the endpoint.
    expect([...t.gateway.subs.values()].map((s) => s.pubkey)).toEqual([other.pubkey]);
    expect(t.pushManager.subscription).not.toBeNull();
  });
});

describe("disable before the first read keeps the bootstrap (M7)", () => {
  const l1Store = async () => {
    const gateway = new FakeGateway();
    const a = fakeSigner();
    const b = fakeSigner();
    const store = new MemoryRecordStore();
    const pushManager = new FakePushManager();
    for (const signer of [a, b]) {
      const c = new NostrPushClient({
        gateway: gateway.origin,
        store,
        signer,
        fetch: gateway.fetch,
      });
      const meta = await c.metadata(true);
      const { subscription } = await subscribeWithKey(pushManager, meta.vapid_public_key);
      await c.create({ subscription });
    }
    return { gateway, a, b, store, pushManager };
  };

  it("disable(A) while start() is still reading: B stays on", async () => {
    const { gateway, a, b, store, pushManager } = await l1Store();
    const t = createTestPush({ gateway, signer: a, store, pushManager });
    await t.push.setAccount(a.pubkey);
    const starting = t.push.start();
    expect((await t.push.disable()).ok).toBe(true);
    await starting;
    await t.push.setAccount(b.pubkey);
    await idle(t.push);
    expect(t.push.state.status).toBe("on");
    const stored = await store.getValue<{ accounts: Record<string, { enabled: boolean }> }>(
      STATE_KEY,
    );
    expect(stored?.accounts[a.pubkey]?.enabled).toBe(false);
    expect(stored?.accounts[b.pubkey]?.enabled).toBe(true);
  });

  it("disable(A) without start(): B shows on in the next page", async () => {
    const { gateway, a, b, store, pushManager } = await l1Store();
    const t = createTestPush({ gateway, signer: a, store, pushManager });
    await t.push.setAccount(a.pubkey);
    expect((await t.push.disable()).ok).toBe(true);
    const t2 = createTestPush({ gateway, signer: b, store, pushManager });
    await t2.push.start();
    await t2.push.setAccount(b.pubkey);
    expect(t2.push.state.status).toBe("on");
  });
});

describe("enable's undo runs under the lock (m3)", () => {
  it("a second tap failing at the signer does not drop the subscription the first tap's create uses", async () => {
    const signer = fakeSigner();
    const s = { ...signer, getPublicKey: signer.getPublicKey, signEvent: signer.signEvent };
    const t = await started({ signer, options: { signer: s } });
    let releaseFirst = () => {};
    let rejectSecond = () => {};
    let n = 0;
    s.getPublicKey = async () => {
      const i = ++n;
      await new Promise<void>((resolve, reject) => {
        if (i === 1) {
          releaseFirst = resolve;
        } else {
          rejectSecond = () => reject(new Error("closed"));
        }
      });
      return signer.pubkey;
    };
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const first = t.push.enable();
    const second = t.push.enable();
    await tick();
    releaseFirst();
    await held.reached;
    rejectSecond();
    await tick();
    held.release();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(false);
    expect(t.pushManager.subscription).not.toBeNull();
    expect([...t.gateway.subs.values()][0]?.endpoint).toBe(t.pushManager.subscription?.endpoint);
  });
});
