/** Exit-matrix properties asserted one by one (review r1: M10). */

import {
  createTestPush,
  FakeGateway,
  FakePushManager,
  type FakeSigner,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { MemoryRecordStore } from "@nostr-push/sw/store";
import { describe, expect, it } from "vitest";
import { NostrPushClient, subscribeWithKey } from "../src/index.ts";
import { casAccount, emptyState, STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;
const ONE = /^\/v1\/subscriptions\/[^/]+$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

const started = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

/** Every category list sent in a create or PATCH body. */
const sent = (t: { gateway: FakeGateway }) =>
  [...t.gateway.bodies("POST", CREATE), ...t.gateway.bodies("PATCH", ONE)].map(
    (b) => (b as { preferences?: { categories?: string[] } }).preferences?.categories ?? [],
  );

const otherGateway = () => {
  const g = new FakeGateway("https://other.example.com");
  const k = new Uint8Array(65).fill(7);
  k[0] = 4;
  g.meta.vapid_public_key = Buffer.from(k).toString("base64url");
  return g;
};

const fetchBoth =
  (a: FakeGateway, b: FakeGateway): typeof fetch =>
  (input, init) =>
    String(input).startsWith(b.origin) ? b.fetch(input, init) : a.fetch(input, init);

/** Holds the lock (as another tab would) until `release()`. */
const holdLock = (t: TestPush) => {
  let release = () => {};
  void t.locks.request(
    "nostr-push",
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  return () => release();
};

const twoAccounts = async (over: Parameters<typeof createTestPush>[0] = {}) => {
  const a = fakeSigner();
  const b = fakeSigner();
  const signers = new Map<string, FakeSigner>([
    [a.pubkey, a],
    [b.pubkey, b],
  ]);
  const t = createTestPush({
    signer: a,
    ...over,
    options: { ...over.options, signer: (acct) => signers.get(acct) },
  });
  await t.push.start();
  return { t, a, b };
};

describe("the DM rule: desired dm without consent for the device gateway", () => {
  it("a bootstrapped account with dm: repair's re-create sends no dm", async () => {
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
    await client.create({ subscription, preferences: { categories: ["reply", "dm"] } });
    const t = await started({ gateway, signer, store, pushManager });
    // Visible before the re-create: DM off is pending against the record's DM (F12).
    expect(t.push.state).toMatchObject({
      desired: { categories: ["reply"], dm: false },
      applied: { dm: true },
      attention: "pending",
    });
    const before = sent(t).length;
    gateway.subs.clear();
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(sent(t).slice(before)).toEqual([["reply"]]);
    expect(t.push.state).toMatchObject({
      desired: { categories: ["reply"], dm: false },
      applied: { dm: false },
      attention: null,
    });
  });
});

describe("DM consent bindings", () => {
  it("enable: a token made for another account is stale", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    await t.push.setGateway(t.gateway.origin);
    const consent = t.push.createDmConsent();
    await t.push.setAccount(b.pubkey);
    expect(await t.push.enable({ dm: consent })).toMatchObject({
      ok: false,
      reason: "cancelled",
      detail: "staleConsent",
    });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
  });

  it("enable: a token made for another gateway is stale", async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const t = await started({
      gateway: gw,
      configuredGateway: null,
      options: { platform: { fetch: fetchBoth(gw, other) } },
    });
    await t.push.setGateway(gw.origin);
    const consent = t.push.createDmConsent();
    await t.push.setGateway(other.origin);
    expect(await t.push.enable({ dm: consent })).toMatchObject({
      reason: "cancelled",
      detail: "staleConsent",
    });
    expect(other.bodies("POST", CREATE)).toHaveLength(0);
  });

  it("setDm: a token from before a disable/enable cycle is stale", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const consent = t.push.createDmConsent();
    expect((await t.push.disable()).ok).toBe(true);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(await t.push.setDm(consent)).toMatchObject({
      reason: "cancelled",
      detail: "staleConsent",
    });
    expect(sent(t).flat()).not.toContain("dm");
  });

  it("setDm while off: a token made for another gateway is stale", async () => {
    const other = otherGateway();
    const gw = new FakeGateway();
    const t = await started({
      gateway: gw,
      configuredGateway: null,
      options: { platform: { fetch: fetchBoth(gw, other) } },
    });
    await t.push.setGateway(gw.origin);
    const consent = t.push.createDmConsent();
    await t.push.setGateway(other.origin);
    expect(await t.push.setDm(consent)).toMatchObject({ detail: "staleConsent" });
    expect(t.push.state.desired).toBeNull();
  });
});

describe("account switch before the create is sent", () => {
  it("a new account: accountMismatch, nothing sent, the subscription dropped", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    await t.push.setGateway(t.gateway.origin);
    const release = holdLock(t);
    const enabling = t.push.enable();
    await tick();
    await t.push.setAccount(b.pubkey);
    release();
    expect(await enabling).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
    expect(a.prompts + b.prompts).toBe(1);
  });

  it("an account already on: the edit is not recorded for it", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const release = holdLock(t);
    const enabling = t.push.enable({ categories: ["mention"] });
    await tick();
    await t.push.setAccount(b.pubkey);
    release();
    expect(await enabling).toMatchObject({ ok: false, reason: "accountMismatch" });
    const stored = await t.store.getValue<{
      accounts: Record<string, { desired?: { categories?: string[] }; pending?: unknown }>;
    }>(STATE_KEY);
    expect(stored?.accounts[a.pubkey]?.desired?.categories).toEqual(["reply"]);
    expect(stored?.accounts[a.pubkey]?.pending).toBeUndefined();
    expect(t.gateway.bodies("PATCH", ONE)).toHaveLength(0);
  });
});

describe("dropCreated on its own", () => {
  it("a create that lost the epoch CAS is deleted even when no disable cleanup follows", async () => {
    const t = await started();
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const enabling = t.push.enable();
    await held.reached;
    // Another tab wrote its disable intent and went away before its cleanup.
    await t.store.updateValue?.(STATE_KEY, (cur: unknown) => {
      const s = cur as { accounts: Record<string, { enabled: boolean; epoch: number }> };
      const a = s.accounts[t.signer.pubkey] ?? { enabled: false, epoch: 0 };
      return {
        ...s,
        accounts: {
          ...s.accounts,
          [t.signer.pubkey]: { ...a, enabled: false, epoch: a.epoch + 1 },
        },
      };
    });
    held.release();
    expect(await enabling).toMatchObject({ ok: false, reason: "cancelled" });
    expect(t.gateway.subs.size).toBe(0);
    expect((await t.store.listRecords()).filter((r) => !r.retired)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
  });
});

describe("autoRepair never subscribes", () => {
  it("no browser subscription: autoRepair asks for a gesture instead of subscribing", async () => {
    const t = await started({
      options: {
        upkeep: { autoRepair: "whenSignerReady" },
        presence: { state: () => "silent" },
      },
    });
    expect((await t.push.enable()).ok).toBe(true);
    const subscribes = t.pushManager.subscribes;
    t.pushManager.subscription = null;
    await t.push.handleMessage({ type: "nostr-push:endpoint-changed" });
    await tick();
    await idle(t.push);
    expect(t.pushManager.subscribes).toBe(subscribes);
    expect(t.push.state.lastOutcome).toMatchObject({
      reason: "needsUserGesture",
      detail: "resubscribe",
    });
    expect(t.push.state.attention).toBe("repair");
  });
});

describe("the epoch CAS needs `enabled` for ordinary commits", () => {
  it("casAccount refuses an enabled-mode commit for an account that is off", () => {
    const s = emptyState();
    s.accounts.ab = { enabled: false, epoch: 3, updatedAt: 0 };
    expect(casAccount(s, "ab", 3, "enabled", 1, (a) => ({ ...a, sub: "x" }))).toBeUndefined();
    expect(casAccount(s, "ab", 3, "offEdit", 1, (a) => ({ ...a, sub: "x" }))).toBeDefined();
    expect(casAccount(s, "ab", 3, "enable", 1, (a) => a)?.accounts.ab?.enabled).toBe(true);
  });

  it("withClient's commit does nothing while the account is off", async () => {
    const t = await started();
    const r = await t.push.withClient((_client, low) =>
      low.commit({
        sub: "x",
        applied: { categories: ["reply"], dm: false, id: "x", status: "active", expiresAt: 0 },
      }),
    );
    expect(r).toEqual({ ok: true, value: false });
    expect(t.push.state).toMatchObject({ status: "off", applied: null });
  });
});
