/** Manager enable / disable: GUIDE §4 order, races (design §5.3), signer binding, DM consent. */
import { generateSecretKey } from "@nostr-push/protocol";
import { describe, expect, it } from "vitest";
import { STATE_KEY } from "../src/manager/state.ts";
import {
  createTestPush,
  type FakeSigner,
  fakeSigner,
  idle,
  type TestPush,
} from "../src/testing/index.ts";

const CREATE = /^\/v1\/subscriptions$/;

const ready = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  return t;
};

/** Two accounts on one manager, each with its own signer. */
const twoAccounts = async () => {
  const a = fakeSigner();
  const b = fakeSigner();
  const signers = new Map<string, FakeSigner>([
    [a.pubkey, a],
    [b.pubkey, b],
  ]);
  const t = createTestPush({ signer: a, options: { signer: (acct) => signers.get(acct) } });
  await t.push.start();
  return { t, a, b };
};

const categoriesSent = (t: TestPush): string[][] =>
  [
    ...t.gateway.bodies("POST", CREATE),
    ...t.gateway.bodies("PATCH", /^\/v1\/subscriptions\/[^/]+$/),
  ].map((b) => (b as { preferences?: { categories?: string[] } }).preferences?.categories ?? []);

describe("enable", () => {
  it("permission, subscribe, create: on with the chosen categories", async () => {
    const t = await ready();
    const r = await t.push.enable({ categories: ["reply", "mention"] });
    expect(r).toMatchObject({ ok: true, value: { categories: ["reply", "mention"], dm: false } });
    expect(t.push.state).toMatchObject({
      status: "on",
      desired: { categories: ["reply", "mention"], dm: false },
      applied: { categories: ["reply", "mention"], status: "active" },
      attention: null,
      lastOutcome: null,
    });
    expect(t.gateway.subs.size).toBe(1);
    expect(t.pushManager.subscribes).toBe(1);
  });

  it("without input: defaultCategories, filtered to the advertised ones", async () => {
    const t = await ready({ options: { defaultCategories: ["reply", "zap"] } });
    const r = await t.push.enable();
    expect(r).toMatchObject({ ok: true, value: { categories: ["reply"] } });
  });

  it("noAccount before setAccount and after sign-out", async () => {
    const t = createTestPush();
    await t.push.start();
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "noAccount",
      action: "login",
    });
    await t.push.setAccount(null);
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "noAccount" });
  });

  it("permission denied: permissionDenied, nothing subscribed; a dismissed prompt asks for a tap", async () => {
    const t = await ready();
    t.notification.permission = "default";
    t.notification.answer = "denied";
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "permissionDenied",
      action: "openSettings",
    });
    expect(t.pushManager.subscribes).toBe(0);
    expect(t.push.state.permission).toBe("denied");
    const t2 = await ready();
    t2.notification.permission = "default";
    t2.notification.answer = "default";
    expect(await t2.push.enable()).toMatchObject({ ok: false, reason: "needsUserGesture" });
    expect(t2.pushManager.subscribes).toBe(0);
  });

  it("gateway not loaded yet: loads it and asks for another tap unless permission is granted", async () => {
    const t = await ready({ configuredGateway: null });
    t.notification.permission = "default";
    await t.push.setGateway(t.gateway.origin);
    t.push.clearGateway();
    expect(t.push.state.gateway).toBeNull();
    // The configured/persisted gateway is unknown: nothing to load.
    expect(await t.push.enable()).toMatchObject({ reason: "refused", detail: "noGateway" });
    const t2 = await ready();
    t2.push.clearGateway();
    t2.notification.permission = "default";
    expect(await t2.push.enable()).toMatchObject({
      ok: false,
      reason: "needsUserGesture",
      detail: "gatewayLoaded",
    });
    expect(t2.notification.prompts).toBe(0);
    expect((await t2.push.enable()).ok).toBe(true);
    expect(t2.notification.prompts).toBe(1);
  });

  it("presence none: signerUnavailable before any prompt or subscribe", async () => {
    const t = await ready({ options: { presence: { state: () => "none" } } });
    t.notification.permission = "default";
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "signerUnavailable",
      detail: "readOnlySigner",
      action: "login",
    });
    expect(t.notification.prompts).toBe(0);
    expect(t.pushManager.subscribes).toBe(0);
    expect(t.signer.prompts).toBe(0);
  });

  it("presence not settled yet: needsUserGesture, no prompt", async () => {
    const t = await ready({
      options: { presence: { state: () => "interactive", whenReady: () => new Promise(() => {}) } },
    });
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "needsUserGesture" });
    expect(t.pushManager.subscribes).toBe(0);
  });

  it("a refused create (403) unsubscribes the browser again", async () => {
    const t = await ready();
    t.gateway.denied.add(t.signer.pubkey);
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "refused",
      gateway: { status: 403, code: "closed" },
    });
    expect(t.pushManager.subscription).toBeNull();
    expect(t.push.state.status).toBe("off");
    expect(t.push.state.lastOutcome?.reason).toBe("refused");
  });

  it("429 limit is refused (deleteStale), 429 rate is retryLater with Retry-After", async () => {
    const t = await ready();
    t.gateway.failNext({ status: 429, code: "limit" }, { method: "POST", path: CREATE });
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "refused",
      action: "deleteStale",
      gateway: { status: 429, code: "limit" },
    });
    t.gateway.failNext(
      { status: 429, code: "rate", retryAfter: 30 },
      { method: "POST", path: CREATE },
    );
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "retryLater",
      retryAfter: 30,
      gateway: { status: 429, code: "rate" },
    });
    expect((await t.push.enable()).ok).toBe(true);
  });

  it("offline and 5xx: retryLater, nothing committed", async () => {
    const t = await ready();
    t.gateway.failNext("network", { method: "POST", path: CREATE });
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "retryLater",
      detail: "network",
    });
    t.gateway.failNext(
      { status: 503, code: "bridge_unavailable" },
      { method: "POST", path: CREATE },
    );
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "retryLater" });
    expect(t.push.state.status).toBe("off");
  });

  it("a push service error from subscribe is failed, a missing gesture is needsUserGesture", async () => {
    const t = await ready();
    t.pushManager.failSubscribe = new DOMException("push service", "AbortError");
    expect(await t.push.enable()).toMatchObject({
      ok: false,
      reason: "failed",
      detail: "pushService",
    });
    t.pushManager.failSubscribe = new DOMException("no gesture", "NotAllowedError");
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "needsUserGesture" });
  });

  it("enable when already on applies the input as an edit (one subscription)", async () => {
    const t = await ready();
    await t.push.enable({ categories: ["reply"] });
    const r = await t.push.enable({ categories: ["reply", "repost"] });
    expect(r).toMatchObject({ ok: true, value: { categories: ["reply", "repost"] } });
    expect(t.gateway.subs.size).toBe(1);
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(1);
  });
});

describe("disable", () => {
  it("deletes with the bearer token, unsubscribes, never calls the signer", async () => {
    const t = await ready();
    await t.push.enable();
    const prompts = t.signer.prompts;
    const r = await t.push.disable();
    expect(r).toEqual({ ok: true, value: { pendingDeletes: 0 } });
    expect(t.signer.prompts).toBe(prompts);
    expect(t.gateway.subs.size).toBe(0);
    expect(t.pushManager.subscription).toBeNull();
    expect(t.push.state.status).toBe("off");
    expect(await t.store.listRecords()).toEqual([]);
  });

  it("a failed delete stays pending (retried by upkeep)", async () => {
    const t = await ready();
    await t.push.enable();
    t.gateway.failNext("network", { method: "DELETE" });
    expect(await t.push.disable()).toEqual({ ok: true, value: { pendingDeletes: 1 } });
    expect(t.push.state.status).toBe("off");
    await t.push.setAccount(null);
    await t.push.setAccount(t.signer.pubkey); // after start: one upkeep → retryRetiredDeletes
    await idle(t.push);
    expect(await t.store.listRecords()).toEqual([]);
  });

  it("disable when off cleans leftovers (idempotent)", async () => {
    const t = await ready();
    expect(await t.push.disable()).toEqual({ ok: true, value: { pendingDeletes: 0 } });
  });

  it("keeps the browser subscription while another account's record uses it", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    expect(t.push.state.otherAccounts).toEqual([a.pubkey]);
    expect(await t.push.disable()).toMatchObject({ ok: true });
    expect(t.pushManager.subscription).not.toBeNull();
    await t.push.setAccount(a.pubkey);
    expect(t.push.state.status).toBe("on");
    // disable of another account by pubkey (no signer).
    expect(await t.push.disable({ account: a.pubkey })).toMatchObject({ ok: true });
    expect(t.pushManager.subscription).toBeNull();
  });

  it("sign-out keeps registrations (Q3)", async () => {
    const t = await ready();
    await t.push.enable();
    await t.push.setAccount(null);
    expect(t.push.state.status).toBe("noAccount");
    expect(t.gateway.subs.size).toBe(1);
    await t.push.setAccount(t.signer.pubkey);
    expect(t.push.state.status).toBe("on");
  });
});

describe("races (design §5.3)", () => {
  it("disable during enable: the create that landed is deleted, cancelled", async () => {
    const t = await ready();
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const enabling = t.push.enable();
    await held.reached;
    const disabling = t.push.disable();
    held.release();
    expect(await enabling).toMatchObject({ ok: false, reason: "cancelled" });
    expect(await disabling).toMatchObject({ ok: true });
    expect(t.gateway.subs.size).toBe(0);
    expect(t.pushManager.subscription).toBeNull();
    expect(t.push.state.status).toBe("off");
    expect(await t.store.listRecords()).toEqual([]);
  });

  it("disable while the permission prompt is open: no subscribe, no create", async () => {
    const t = await ready();
    t.notification.permission = "default";
    let answer: (v: "granted") => void = () => {};
    t.notification.requestPermission = () =>
      new Promise((r) => {
        answer = (v) => {
          t.notification.permission = v;
          r(v);
        };
      });
    const enabling = t.push.enable();
    await new Promise((r) => setTimeout(r, 0));
    await t.push.disable();
    answer("granted");
    expect(await enabling).toMatchObject({ ok: false, reason: "cancelled" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
  });

  it("disable B vs enable A: A commits, the subscription stays for A", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await t.push.setAccount(a.pubkey);
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const enabling = t.push.enable();
    await held.reached;
    const disablingB = t.push.disable({ account: b.pubkey });
    held.release();
    expect(await enabling).toMatchObject({ ok: true });
    expect(await disablingB).toMatchObject({ ok: true });
    expect(t.push.state.status).toBe("on");
    expect(t.push.state.otherAccounts).toEqual([]);
    expect(t.pushManager.subscription).not.toBeNull();
    const stored = await t.store.getValue<{ accounts: Record<string, { enabled: boolean }> }>(
      STATE_KEY,
    );
    expect(stored?.accounts[a.pubkey]?.enabled).toBe(true);
    expect(stored?.accounts[b.pubkey]?.enabled).toBe(false);
  });

  it("signer switch before create: accountMismatch, nothing sent, subscription dropped", async () => {
    const other = generateSecretKey();
    const signer = fakeSigner({ switchTo: { secretKey: other, afterPrompts: 1 } });
    const t = await ready({ signer });
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
    expect(t.gateway.subs.size).toBe(0);
    expect(t.pushManager.subscription).toBeNull();
    expect(t.push.state.status).toBe("off");
  });

  it("signer of another account at the start: accountMismatch before subscribe's create", async () => {
    const t = await ready();
    await t.push.setAccount(fakeSigner().pubkey);
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
  });

  it("account switch after create was sent: committed to the account it was made for", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const enabling = t.push.enable();
    await held.reached;
    await t.push.setAccount(b.pubkey);
    held.release();
    expect(await enabling).toMatchObject({ ok: true });
    expect(t.push.state.status).toBe("off"); // B
    expect(t.push.state.otherAccounts).toEqual([a.pubkey]);
    await t.push.setAccount(a.pubkey);
    expect(t.push.state.status).toBe("on");
  });

  it("hung signer: signTimeoutMs → signerUnavailable and the lock is released", async () => {
    const t = await ready({ options: { signTimeoutMs: 50 } });
    expect(await t.push.setGateway(t.gateway.origin, { verifyAccount: true })).toMatchObject({
      ok: true,
    });
    t.signer.hang = true;
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "signerUnavailable" });
    expect(t.pushManager.subscription).toBeNull();
    // The lock is free again.
    expect(await t.push.disable()).toMatchObject({ ok: true });
  });

  it("hung signer before the lock (account check): signerUnavailable", async () => {
    const t = await ready({ options: { signTimeoutMs: 50 } });
    t.signer.hang = true;
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "signerUnavailable" });
  });
});

describe("DM consent", () => {
  it("dm only with a consent token: in the create body, and never without consent", async () => {
    const t = await ready();
    await t.push.setGateway(t.gateway.origin);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(categoriesSent(t).flat()).not.toContain("dm");
    await t.push.disable();
    const consent = t.push.createDmConsent();
    const r = await t.push.enable({ categories: ["reply"], dm: consent });
    expect(r).toMatchObject({ ok: true, value: { dm: true } });
    expect(categoriesSent(t).at(-1)).toEqual(["reply", "dm"]);
    // Disable clears the consent and desired.dm: a later enable sends no dm.
    await t.push.disable();
    expect(t.push.state.desired?.dm).toBe(false);
    expect((await t.push.enable()).ok).toBe(true);
    expect(categoriesSent(t).at(-1)).toEqual(["reply"]);
    // An edit on a subscription without dm and without consent never adds it.
    expect((await t.push.setCategories(["reply", "mention"])).ok).toBe(true);
    expect(categoriesSent(t).at(-1)).toEqual(["reply", "mention"]);
  });

  it("a token goes stale after a disable (any tab): cancelled, nothing sent", async () => {
    const t = await ready();
    await t.push.setGateway(t.gateway.origin);
    const consent = t.push.createDmConsent();
    await t.push.disable();
    expect(await t.push.enable({ dm: consent })).toMatchObject({
      ok: false,
      reason: "cancelled",
      detail: "staleConsent",
    });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
    expect(t.pushManager.subscription).toBeNull();
  });

  it("a token goes stale after an account switch: cancelled", async () => {
    const { t, a, b } = await twoAccounts();
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const consent = t.push.createDmConsent();
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(await t.push.setDm(consent)).toMatchObject({
      reason: "cancelled",
      detail: "staleConsent",
    });
    expect(categoriesSent(t).flat()).not.toContain("dm");
  });

  it("setDm with a fresh token PATCHes dm; setDm(false) removes it", async () => {
    const t = await ready();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(await t.push.setDm(t.push.createDmConsent())).toMatchObject({
      ok: true,
      value: { dm: true },
    });
    expect(categoriesSent(t).at(-1)).toEqual(["reply", "dm"]);
    expect(await t.push.setDm(false)).toMatchObject({ ok: true, value: { dm: false } });
    expect(categoriesSent(t).at(-1)).toEqual(["reply"]);
  });
});
