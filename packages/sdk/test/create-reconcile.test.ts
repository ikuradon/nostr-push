/** Issue #16: create() after the record is stored, and the preferences of reconcile's re-create. */
import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleContactList, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { type PendingCreate, pendingCreateKey } from "@nostr-push/sw/store";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CreateInput,
  MemoryRecordStore,
  NostrPushClient,
  NostrPushError,
  type RoutingRecord,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const API = "https://push.example.com/v1";
const E1 = "https://web.push.apple.com/send/one";
const E2 = "https://web.push.apple.com/send/two";
const alice: Nip07Signer = {
  getPublicKey: async () => TEST_PUBKEYS.alice,
  signEvent: async (t) => finalizeEvent(t, TEST_SECRET_KEYS.alice),
};

let gw: MockGateway;
let store: MemoryRecordStore;
let client: NostrPushClient;

const input = (endpoint: string, over: Partial<CreateInput> = {}): CreateInput => ({
  subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
  ...over,
});
const elsewhere = () =>
  new NostrPushClient({
    gateway: gw.origin,
    store: new MemoryRecordStore(),
    signer: alice,
    fetch: gw.fetch,
    now: () => gw.now,
  });
const networkError = () => {
  throw new TypeError("network error");
};
const fail = (status: number, error: string) => () =>
  new Response(JSON.stringify({ error }), { status });
const PATCH = /^\/v1\/subscriptions\/[^/]+$/;
const loseCreateResponse = () =>
  gw.overrides.push({
    method: "POST",
    path: /^\/v1\/subscriptions$/,
    respond: networkError,
    process: true,
  });

beforeEach(() => {
  gw = new MockGateway();
  store = new MemoryRecordStore();
  client = new NostrPushClient({
    gateway: gw.origin,
    store,
    signer: alice,
    fetch: gw.fetch,
    now: () => gw.now,
  });
});

describe("create resolves once the record is stored", () => {
  it("reports a failed PATCH of a lost create's differences instead of rejecting", async () => {
    loseCreateResponse();
    await expect(client.create(input(E1))).rejects.toThrow("network error");
    gw.overrides.push({ method: "PATCH", path: PATCH, respond: fail(500, "internal") });
    const r = await client.create(input(E1, { preferences: { categories: ["dm"] } }));
    expect(r.created).toBe(false);
    expect(r.patched).toBe(false);
    expect(r.incomplete).toHaveLength(1);
    expect(r.incomplete[0]).toMatchObject({
      stage: "settings",
      change: { preferences: { categories: ["dm"] } },
    });
    expect((r.incomplete[0] as { error: unknown }).error).toBeInstanceOf(NostrPushError);
    // The record holds the new (only working) token and the gateway's actual preferences.
    const rec = await client.record(r.settings.id);
    expect(rec?.token).toBe(gw.subs.get(r.settings.id)?.token);
    expect(rec?.preferences?.categories).toEqual(r.settings.preferences.categories);
    expect(rec?.preferences?.categories).not.toContain("dm");
  });

  it("reports a failed read after the PATCH met 409", async () => {
    loseCreateResponse();
    await expect(client.create(input(E1))).rejects.toThrow();
    gw.overrides.push({ method: "PATCH", path: PATCH, respond: fail(409, "generation") });
    gw.overrides.push({ method: "GET", path: PATCH, respond: networkError });
    const r = await client.create(input(E1, { label: "Laptop" }));
    expect(r.incomplete).toMatchObject([{ stage: "settings", change: { label: "Laptop" } }]);
    expect(await client.record(r.settings.id)).toBeDefined();
  });

  it("reports lists not delivered after a 413 instead of rejecting", async () => {
    gw.maxBodyBytes = 600;
    const lists = [sampleContactList(1), sampleContactList(2)];
    gw.overrides.push({
      method: "POST",
      path: /\/lists$/,
      respond: fail(500, "internal"),
    });
    const r = await client.create(input(E1, { lists }));
    expect(r.created).toBe(true);
    expect(r.incomplete).toEqual([
      { stage: "lists", lists: [lists[0]], error: expect.any(NostrPushError) },
    ]);
    expect(await client.record(r.settings.id)).toBeDefined();
  });

  it("is complete (empty incomplete) on success", async () => {
    const r = await client.create(input(E1, { preferences: { categories: ["reply"] } }));
    expect(r.incomplete).toEqual([]);
    expect((await client.record(r.settings.id))?.preferences?.categories).toEqual(["reply"]);
  });
});

describe("records keep the last known preferences", () => {
  it("updates them on change, modify and read", async () => {
    const { settings } = await client.create(input(E1));
    await client.change(settings.id, { preferences: { categories: ["mention"] } }, 2);
    expect((await client.record(settings.id))?.preferences?.categories).toEqual(["mention"]);
    await client.modify(settings.id, () => ({ preferences: { categories: ["dm", "reply"] } }));
    expect((await client.record(settings.id))?.preferences?.categories).toEqual(["dm", "reply"]);
    // Changed by another device: a read brings the record up to date.
    const sub = gw.subs.get(settings.id);
    if (sub) {
      sub.settings.preferences = { ...sub.settings.preferences, categories: ["zap"] };
    }
    await client.read(settings.id);
    expect((await client.record(settings.id))?.preferences?.categories).toEqual(["zap"]);
  });
});

describe("reconcile re-creates with the record's last known preferences", () => {
  /** Alice's flagged record `x` (E1) and another subscription on the gateway holding E2. */
  const setup = async (prefs: RoutingRecord["preferences"] | undefined) => {
    const own = new MemoryRecordStore();
    const created = await new NostrPushClient({
      gateway: gw.origin,
      store: own,
      signer: alice,
      fetch: gw.fetch,
      now: () => gw.now,
    }).create(input(E1));
    const xr = (await own.getRecord(API, created.settings.id, TEST_PUBKEYS.alice)) as RoutingRecord;
    const { preferences: _p, ...legacy } = xr;
    await store.putRecord({
      ...legacy,
      endpointNeedsUpdate: true,
      ...(prefs ? { preferences: prefs } : {}),
    });
    const y = await elsewhere().create(input(E2));
    gw.overrides.push({
      method: "PUT",
      path: /\/endpoint$/,
      respond: () =>
        new Response(JSON.stringify({ error: "endpoint_exists", id: y.settings.id }), {
          status: 409,
        }),
    });
    return { x: xr, y: y.settings };
  };
  const dmOnly = {
    categories: ["dm" as const],
    from: "all" as const,
    mutes: {},
    public_mute_list: true,
  };

  it("applies them to the adopted subscription and reports the re-create", async () => {
    const { x, y } = await setup(dmOnly);
    expect(y.preferences.categories).not.toEqual(["dm"]);
    const seen = gw.seen.length;
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.repaired).toEqual([y.id]);
    expect(out.removed).toEqual([x.sub]);
    expect(out.recreated).toEqual([
      { from: x.sub, id: y.id, settings: expect.any(Object), preferences: "applied" },
    ]);
    expect(out.recreated[0]?.settings.preferences.categories).toEqual(["dm"]);
    // One extra signature only: the PATCH (no read before it).
    expect(
      gw.seen
        .slice(seen)
        .filter((s) => s.auth === "nip98")
        .map((s) => s.method),
    ).toEqual(["POST", "PATCH"]);
    expect(gw.subs.get(y.id)?.settings.preferences.categories).toEqual(["dm"]);
    expect((await client.record(y.id))?.preferences?.categories).toEqual(["dm"]);
    // The POST carried them as well (used when the gateway creates anew).
    const post = gw.seen
      .filter((s) => s.method === "POST" && s.path === "/v1/subscriptions")
      .at(-1);
    expect((post?.body as { preferences?: unknown } | undefined)?.preferences).toEqual(dmOnly);
  });

  it("sends them with the create when the gateway creates anew", async () => {
    const { x, y } = await setup(dmOnly);
    gw.subs.delete(y.id);
    const out = await client.reconcile({ subscription: input(E2).subscription });
    const id = out.recreated[0]?.id as string;
    expect(id).not.toBe(y.id);
    expect(out.recreated).toMatchObject([{ from: x.sub, id, preferences: "applied" }]);
    expect(gw.subs.get(id)?.settings.preferences.categories).toEqual(["dm"]);
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
  });

  it("reports a legacy record without preferences as none and leaves the settings alone", async () => {
    const { x, y } = await setup(undefined);
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.recreated).toEqual([
      { from: x.sub, id: y.id, settings: expect.any(Object), preferences: "none" },
    ]);
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
  });

  it("reports a failed PATCH as failed, still repaired", async () => {
    const { x, y } = await setup(dmOnly);
    gw.overrides.push({ method: "PATCH", path: PATCH, respond: fail(500, "internal") });
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.repaired).toEqual([y.id]);
    expect(out.failed).toEqual([]);
    expect(out.recreated).toMatchObject([
      { from: x.sub, id: y.id, preferences: "failed", wanted: dmOnly },
    ]);
    expect(out.recreated[0]?.error).toBeInstanceOf(NostrPushError);
  });

  it("retries without preferences the gateway refuses; the repair still succeeds", async () => {
    const { x, y } = await setup(dmOnly);
    gw.overrides.push({
      method: "POST",
      path: /^\/v1\/subscriptions$/,
      respond: fail(400, "too_many"),
    });
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.repaired).toEqual([y.id]);
    expect(out.failures).toEqual([]);
    expect(out.recreated).toMatchObject([
      { from: x.sub, id: y.id, preferences: "failed", wanted: dmOnly },
    ]);
    expect(out.recreated[0]?.error).toMatchObject({ status: 400, code: "too_many" });
    const posts = gw.seen.filter((s) => s.method === "POST" && s.path === "/v1/subscriptions");
    expect(
      (posts.at(-1)?.body as { preferences?: unknown } | undefined)?.preferences,
    ).toBeUndefined();
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
  });

  it("keeps an adopted subscription edited after its creation", async () => {
    const { x, y } = await setup(dmOnly);
    const sub = gw.subs.get(y.id);
    if (sub) {
      sub.settings.generation = 2;
    }
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.recreated).toMatchObject([
      { from: x.sub, id: y.id, preferences: "kept", wanted: dmOnly },
    ]);
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
    expect(gw.subs.get(y.id)?.settings.preferences.categories).not.toEqual(["dm"]);
  });

  it("keeps the settings of this device's own lost create for the endpoint", async () => {
    const { x, y } = await setup(dmOnly);
    await store.setValue<PendingCreate>(pendingCreateKey(API, TEST_PUBKEYS.alice, E2), {
      gateway: API,
      to: TEST_PUBKEYS.alice,
      endpoint: E2,
      createId: y.create_id as string,
      startedAt: gw.now,
    });
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.recreated).toMatchObject([
      { from: x.sub, id: y.id, preferences: "kept", wanted: dmOnly },
    ]);
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
    expect(gw.subs.get(y.id)?.settings.preferences.categories).not.toEqual(["dm"]);
  });

  for (const holder of ["kept", "gone"] as const) {
    it(`applies them after an earlier re-create failed (holder ${holder})`, async () => {
      const { x, y } = await setup(dmOnly);
      gw.overrides.push({
        method: "POST",
        path: /^\/v1\/subscriptions$/,
        respond: fail(500, "internal"),
      });
      const first = await client.reconcile({ subscription: input(E2).subscription });
      expect(first.failures).toMatchObject([{ id: x.sub, code: "endpoint_exists" }]);
      if (holder === "gone") {
        gw.subs.delete(y.id);
      }
      gw.overrides.push({
        method: "PUT",
        path: /\/endpoint$/,
        respond: () =>
          new Response(JSON.stringify({ error: "endpoint_exists", id: y.id }), { status: 409 }),
      });
      const out = await client.reconcile({ subscription: input(E2).subscription });
      expect(out.recreated).toMatchObject([{ from: x.sub, preferences: "applied" }]);
      const id = out.recreated[0]?.id as string;
      expect(gw.subs.get(id)?.settings.preferences.categories).toEqual(["dm"]);
    });
  }

  it("reports an unreadable pending create per record and goes on (#19)", async () => {
    const { x, y } = await setup(dmOnly);
    // An older, unflagged subscription of the same account, due for renewal.
    const other = new MemoryRecordStore();
    const z = await new NostrPushClient({
      gateway: gw.origin,
      store: other,
      signer: alice,
      fetch: gw.fetch,
      now: () => gw.now,
    }).create(input("https://web.push.apple.com/send/three"));
    const zr = (await other.getRecord(API, z.settings.id, TEST_PUBKEYS.alice)) as RoutingRecord;
    await store.putRecord({ ...zr, createdAt: x.createdAt - 1 });
    const getValue = store.getValue.bind(store);
    const broken = new Error("idb");
    store.getValue = async <T>(key: string) => {
      if (key === pendingCreateKey(API, TEST_PUBKEYS.alice, E2)) {
        throw broken;
      }
      return getValue<T>(key);
    };
    const seen = gw.seen.length;
    const out = await client.reconcile({
      subscription: input(E2).subscription,
      renewAfterSeconds: 0,
    });
    expect(out.failures).toEqual([
      { id: x.sub, stage: "repair", status: 409, code: "endpoint_exists", error: broken },
    ]);
    expect(out.renewed).toEqual([zr.sub]);
    expect(out.recreated).toEqual([]);
    // Nothing is re-created without knowing the pending entry.
    expect(
      gw.seen.slice(seen).some((s) => s.method === "POST" && s.path === "/v1/subscriptions"),
    ).toBe(false);
    expect(gw.subs.has(y.id)).toBe(true);
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      endpointNeedsUpdate: true,
      retired: false,
    });
  });

  it("reports an unreadable record per record and goes on", async () => {
    const { x } = await setup(dmOnly);
    const other = new MemoryRecordStore();
    const z = await new NostrPushClient({
      gateway: gw.origin,
      store: other,
      signer: alice,
      fetch: gw.fetch,
      now: () => gw.now,
    }).create(input("https://web.push.apple.com/send/three"));
    const zr = (await other.getRecord(API, z.settings.id, TEST_PUBKEYS.alice)) as RoutingRecord;
    await store.putRecord({ ...zr, createdAt: x.createdAt - 1 });
    const getRecord = store.getRecord.bind(store);
    const broken = new Error("idb");
    store.getRecord = async (gateway, sub, to) => {
      if (sub === x.sub) {
        throw broken;
      }
      return getRecord(gateway, sub, to);
    };
    const out = await client.reconcile({
      subscription: input(E2).subscription,
      renewAfterSeconds: 0,
    });
    expect(out.failures).toEqual([{ id: x.sub, stage: "repair", error: broken }]);
    expect(out.failed).toEqual([x.sub]);
    expect(out.renewed).toEqual([zr.sub]);
  });

  it("keeps settings edited between the create and the PATCH (409 generation)", async () => {
    const { x, y } = await setup(dmOnly);
    gw.overrides.push({ method: "PATCH", path: PATCH, respond: fail(409, "generation") });
    const out = await client.reconcile({ subscription: input(E2).subscription });
    expect(out.recreated).toMatchObject([
      { from: x.sub, id: y.id, preferences: "kept", wanted: dmOnly },
    ]);
  });
});

describe("local store failures after the gateway answered", () => {
  it("create resolves when the pending create cannot be cleared", async () => {
    const original = store.deleteValue.bind(store);
    store.deleteValue = async () => {
      throw new Error("idb");
    };
    const r = await client.create(input(E1));
    store.deleteValue = original;
    expect(r.created).toBe(true);
    expect(await client.record(r.settings.id)).toBeDefined();
  });

  it("read and change resolve when the record cannot be updated", async () => {
    const { settings } = await client.create(input(E1));
    store.updateRecord = async () => {
      throw new Error("idb");
    };
    await expect(client.read(settings.id)).resolves.toMatchObject({ id: settings.id });
    await expect(
      client.change(settings.id, { preferences: { categories: ["dm"] } }, 2),
    ).resolves.toMatchObject({ generation: 2 });
  });
});
