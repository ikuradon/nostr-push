/** Manager core: construction, state contract, persistence, bootstrap, account and gateway. */

import { createTestPush, FakeGateway, FakePushManager, fakeSigner } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import {
  MemoryRecordStore,
  NostrPushClient,
  type RecordStore,
  subscribeWithKey,
} from "../src/index.ts";
import { createNostrPush, type PushState } from "../src/manager/index.ts";
import { STATE_KEY } from "../src/manager/state.ts";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("construction", () => {
  it("throws TypeError for a store without updateValue", () => {
    const store = new MemoryRecordStore() as RecordStore;
    const bare: RecordStore = {
      getRecord: store.getRecord.bind(store),
      putRecord: store.putRecord.bind(store),
      updateRecord: store.updateRecord.bind(store),
      deleteRecord: store.deleteRecord.bind(store),
      listRecords: store.listRecords.bind(store),
      getValue: store.getValue.bind(store),
      setValue: store.setValue.bind(store),
      deleteValue: store.deleteValue.bind(store),
      listValues: store.listValues.bind(store),
    };
    expect(() => createNostrPush({ store: bare })).toThrow(TypeError);
  });

  it("touches no browser global before start (SSR) and has no listeners until start", async () => {
    // No platform seams and no store: nothing is read until used.
    const push = createNostrPush({ gateway: "https://push.example.com" });
    expect(push.state.status).toBe("loading");
    expect(push.state.permission).toBe("unsupported");
    push.dispose();

    const t = createTestPush();
    expect(t.serviceWorker.listeners).toBe(0);
    expect(t.document.listeners() + t.window.listeners()).toBe(0);
    expect(t.channels.channels).toHaveLength(0);
    await t.push.start();
    expect(t.serviceWorker.listeners).toBe(1);
    expect(t.document.listeners("visibilitychange")).toBe(1);
    expect(t.window.listeners("online")).toBe(1);
    expect(t.channels.channels).toHaveLength(1);
    await flush();
    expect(t.permissions.status.listeners("change")).toBe(1);
    t.push.dispose();
    expect(t.serviceWorker.listeners).toBe(0);
    expect(t.document.listeners() + t.window.listeners()).toBe(0);
    expect(t.permissions.status.listeners()).toBe(0);
    expect(t.channels.channels[0]?.closed).toBe(true);
    await expect(async () => t.push.enable()).rejects.toThrow("disposed");
  });

  it("rejects bad arguments as programmer errors", async () => {
    const t = createTestPush();
    await expect(t.push.setAccount("npub1xyz")).rejects.toThrow(TypeError);
    // biome-ignore lint/suspicious/noExplicitAny: a programmer error on purpose
    expect(() => t.push.setCategories(["reply", "dm" as any])).toThrow(TypeError);
    // biome-ignore lint/suspicious/noExplicitAny: a programmer error on purpose
    expect(() => t.push.enable({ categories: ["dm" as any] })).toThrow(/"dm"/);
    expect(() => createNostrPush({ store: new MemoryRecordStore(), signTimeoutMs: 0 })).toThrow(
      TypeError,
    );
  });
});

describe("state contract", () => {
  it("Svelte store: subscribe calls at once and unsubscribes; getSnapshot is stable between changes", async () => {
    const t = createTestPush();
    const seen: PushState[] = [];
    const unsubscribe = t.push.subscribe((s) => seen.push(s));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(t.push.getSnapshot());
    const before = t.push.getSnapshot();
    expect(t.push.getSnapshot()).toBe(before);
    await t.push.start();
    expect(t.push.state.status).toBe("loading"); // account not told yet
    const afterStart = t.push.getSnapshot();
    expect(t.push.getSnapshot()).toBe(afterStart);
    await t.push.setAccount(t.signer.pubkey);
    expect(t.push.state.status).toBe("off");
    expect(t.push.state.account).toBe(t.signer.pubkey);
    const n = seen.length;
    // Nothing changed: same object, no emission.
    await t.push.setAccount(t.signer.pubkey);
    expect(seen).toHaveLength(n);
    expect(Object.isFrozen(t.push.state)).toBe(true);
    unsubscribe();
    await t.push.setAccount(null);
    expect(seen).toHaveLength(n);
    expect(t.push.state.status).toBe("noAccount");
  });

  it("persists one value under manager\\nstate", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await t.push.enable({ categories: ["reply"] });
    const stored = await t.store.getValue<{ accounts: Record<string, { enabled: boolean }> }>(
      STATE_KEY,
    );
    expect(stored?.accounts[t.signer.pubkey]?.enabled).toBe(true);
    expect((await t.store.listValues("manager\n")).map((v) => v.key)).toEqual([STATE_KEY]);
  });
});

describe("bootstrap from L1 records", () => {
  it("an account with a live routing record at the selected gateway shows on", async () => {
    const gateway = new FakeGateway();
    const signer = fakeSigner();
    const store = new MemoryRecordStore();
    const pushManager = new FakePushManager();
    // An app's own L1 code registered earlier.
    const client = new NostrPushClient({
      gateway: gateway.origin,
      store,
      signer,
      fetch: gateway.fetch,
    });
    const meta = await client.metadata(true);
    const { subscription } = await subscribeWithKey(pushManager, meta.vapid_public_key);
    const { settings } = await client.create({
      subscription,
      preferences: { categories: ["reply", "dm"] },
    });
    const t = createTestPush({ gateway, signer, store, pushManager });
    await t.push.start();
    await t.push.setAccount(signer.pubkey);
    expect(t.push.state.status).toBe("on");
    // DM is not taken over as consented: shown as a pending change against the record (F12).
    expect(t.push.state.desired).toEqual({ categories: ["reply"], dm: false });
    expect(t.push.state.applied).toMatchObject({
      id: settings.id,
      categories: ["reply"],
      dm: true,
    });
    expect(t.push.state.gateway?.origin).toBe(gateway.origin);
    expect(t.push.state.attention).toBe("pending");
    // Bootstrapped once; the routing record was kept as it is.
    expect((await store.listRecords()).map((r) => r.sub)).toEqual([settings.id]);
  });

  it("an empty store starts off", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect(t.push.state.status).toBe("off");
    expect(t.push.state.otherAccounts).toEqual([]);
  });
});

describe("device-wide gateway", () => {
  it("gatewayInUse: another gateway is refused while any account has a live record", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    const other = new FakeGateway("https://other.example.com");
    const fetchBoth: typeof fetch = (input, init) =>
      String(input).startsWith(other.origin)
        ? other.fetch(input, init)
        : t.gateway.fetch(input, init);
    const t2 = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
      options: { platform: { fetch: fetchBoth } },
    });
    await t2.push.start();
    await t2.push.setAccount(t.signer.pubkey);
    const r = await t2.push.setGateway(other.origin);
    expect(r).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "gatewayInUse",
      action: "openSettings",
    });
    expect(t2.push.state.gateway?.origin).toBe(t.gateway.origin);
    expect(t2.push.state.lastOutcome?.detail).toBe("gatewayInUse");
    // Another account cannot use another gateway either: enable uses the device gateway.
    expect(other.subs.size).toBe(0);
  });

  it("a configured gateway that differs from the persisted one with live records loses", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await t.push.enable();
    const t2 = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      configuredGateway: "https://elsewhere.example.com",
    });
    await t2.push.start();
    expect(t2.push.state.gateway?.origin).toBe(t.gateway.origin);
    expect(t2.push.state.lastOutcome).toMatchObject({ reason: "refused", detail: "gatewayInUse" });
  });

  it("setGateway with verifyAccount refuses a signer of another account (nothing loaded for enable)", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(fakeSigner().pubkey);
    const r = await t.push.setGateway(t.gateway.origin, { verifyAccount: true });
    expect(r).toMatchObject({ ok: false, reason: "accountMismatch" });
  });

  it("setGateway loads gateway info; clearGateway forgets an unused one", async () => {
    const t = createTestPush({ configuredGateway: null });
    t.gateway.meta.features = ["user_auth"];
    await t.push.start();
    expect(t.push.state.gateway).toBeNull();
    const r = await t.push.setGateway(`${t.gateway.origin}/some/path`);
    expect(r).toMatchObject({
      ok: true,
      value: {
        origin: t.gateway.origin,
        dmOffered: true,
        categories: ["reply", "mention", "repost", "reaction"],
        features: ["user_auth"],
      },
    });
    expect(await t.push.setGateway("not a url")).toMatchObject({
      reason: "refused",
      detail: "invalidGateway",
    });
    t.push.clearGateway();
    expect(t.push.state.gateway).toBeNull();
  });
});
