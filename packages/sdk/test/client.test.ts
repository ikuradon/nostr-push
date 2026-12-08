import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleContactList, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { activationKey, pendingCreateKey } from "@nostr-push/sw/store";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CreateInput,
  MemoryRecordStore,
  NostrPushClient,
  NostrPushError,
  UnsupportedGatewayError,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const signerFor = (sk: Uint8Array, pk: string): Nip07Signer => ({
  getPublicKey: async () => pk,
  signEvent: async (t) => finalizeEvent(t, sk),
});
const alice = signerFor(TEST_SECRET_KEYS.alice, TEST_PUBKEYS.alice);
const API = "https://push.example.com/v1";
const endpoint = "https://web.push.apple.com/send/abc";

let gw: MockGateway;
let store: MemoryRecordStore;
let client: NostrPushClient;

const input = (over: Partial<CreateInput> = {}): CreateInput => ({
  subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
  preferences: { categories: ["reply"] },
  ...over,
});

const networkError = () => {
  throw new TypeError("network error");
};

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

describe("create", () => {
  it("persists create_id before sending and reuses it after a lost response", async () => {
    gw.overrides.push({
      method: "POST",
      path: /^\/v1\/subscriptions$/,
      respond: networkError,
      process: true,
    });
    await expect(client.create(input())).rejects.toThrow("network error");
    const pending = await store.getValue<{ createId: string }>(
      pendingCreateKey(API, TEST_PUBKEYS.alice, endpoint),
    );
    const sent = (gw.bodies("POST")[0] as { create_id?: string } | undefined)?.create_id;
    expect(pending?.createId).toBe(sent);

    const r = await client.create(input());
    expect(r.created).toBe(false);
    expect(r.patched).toBe(false);
    // The retry (the second POST) sends the same create_id.
    expect((gw.bodies("POST")[1] as { create_id?: string } | undefined)?.create_id).toBe(sent);
    expect(
      await store.getValue(pendingCreateKey(API, TEST_PUBKEYS.alice, endpoint)),
    ).toBeUndefined();
  });

  it("patches differences of its own lost, never-edited create", async () => {
    gw.overrides.push({
      method: "POST",
      path: /^\/v1\/subscriptions$/,
      respond: networkError,
      process: true,
    });
    await expect(client.create(input())).rejects.toThrow();
    const r = await client.create(input({ preferences: { categories: ["reply", "mention"] } }));
    expect(r.patched).toBe(true);
    expect(r.settings.generation).toBe(2);
    expect(r.settings.preferences.categories).toEqual(["reply", "mention"]);
    expect(gw.seen.find((s) => s.method === "PATCH")?.body).toMatchObject({ generation: 2 });
  });

  it("adopts stored settings without patching when the create was not its own", async () => {
    const other = new NostrPushClient({
      gateway: gw.origin,
      store: new MemoryRecordStore(),
      signer: alice,
      fetch: gw.fetch,
      now: () => gw.now,
    });
    await other.create(input());
    const r = await client.create(input({ preferences: { categories: ["mention"] } }));
    expect(r.created).toBe(false);
    expect(r.patched).toBe(false);
    expect(r.settings.preferences.categories).toEqual(["reply"]);
    expect(gw.seen.some((s) => s.method === "PATCH")).toBe(false);
  });

  it("adopts newer settings when the automatic PATCH meets 409", async () => {
    gw.overrides.push({
      method: "POST",
      path: /^\/v1\/subscriptions$/,
      respond: networkError,
      process: true,
    });
    await expect(client.create(input())).rejects.toThrow();
    gw.overrides.push({
      method: "PATCH",
      path: /^\/v1\/subscriptions\/[^/]+$/,
      respond: () =>
        new Response(JSON.stringify({ error: "generation", generation: 5 }), { status: 409 }),
    });
    const r = await client.create(input({ label: "Laptop" }));
    expect(r.patched).toBe(false);
    expect(r.settings.label).toBeNull();
  });

  it("replaces the stored token after a re-create", async () => {
    const a = await client.create(input());
    const t1 = (await client.record(a.settings.id))?.token;
    await client.create(input());
    const t2 = (await client.record(a.settings.id))?.token;
    expect(t2).not.toBe(t1);
  });

  it("re-signs once on 401 and does not loop", async () => {
    const unauthorized = () => new Response(JSON.stringify({ error: "auth" }), { status: 401 });
    gw.overrides.push({ method: "POST", path: /^\/v1\/subscriptions$/, respond: unauthorized });
    expect((await client.create(input())).created).toBe(true);

    const c2 = new NostrPushClient({
      gateway: gw.origin,
      store: new MemoryRecordStore(),
      signer: alice,
      fetch: gw.fetch,
    });
    gw.overrides.push({ method: "GET", path: /^\/v1\/subscriptions$/, respond: unauthorized });
    gw.overrides.push({ method: "GET", path: /^\/v1\/subscriptions$/, respond: unauthorized });
    gw.overrides.push({ method: "GET", path: /^\/v1\/subscriptions$/, respond: unauthorized });
    await expect(c2.list()).rejects.toMatchObject({ status: 401, code: "auth" });
    expect(gw.overrides).toHaveLength(1);
  });

  it("retries without lists on 413 and sends each list alone", async () => {
    gw.maxBodyBytes = 600;
    const lists = [sampleContactList(1), sampleContactList(2)];
    const r = await client.create(input({ lists }));
    expect(r.created).toBe(true);
    const posts = gw.seen.filter((s) => s.path.endsWith("/lists"));
    expect(posts.map((p) => (p.body as { lists: unknown[] }).lists.length)).toEqual([1, 1]);
    expect(posts.every((p) => p.auth === "bearer")).toBe(true);
  });

  it("posts an activation code that arrived before the create response", async () => {
    gw.overrides.push({
      method: "POST",
      path: /^\/v1\/subscriptions$/,
      process: true,
      respond: () => {
        const s = [...gw.subs.values()][0];
        void store.setValue(activationKey(API, s?.settings.id ?? "", TEST_PUBKEYS.alice), {
          gateway: API,
          sub: s?.settings.id,
          to: TEST_PUBKEYS.alice,
          code: "early-code",
          receivedAt: gw.now,
        });
        return new Response(JSON.stringify({ ...s?.settings, token: s?.token }), { status: 201 });
      },
    });
    await client.create(input());
    expect(gw.seen.find((s) => s.path.endsWith("/activate"))?.body).toEqual({ code: "early-code" });
    expect(await store.listValues("activation\n")).toEqual([]);
  });

  it("refuses gateways of another wire version", async () => {
    const g2 = new MockGateway("https://push.example.com", { version: "2" });
    const c = new NostrPushClient({ gateway: g2.origin, store, signer: alice, fetch: g2.fetch });
    await expect(c.create(input())).rejects.toBeInstanceOf(UnsupportedGatewayError);
  });
});

describe("other operations", () => {
  it("modify reads, merges and retries on 409 generation", async () => {
    const { settings } = await client.create(input());
    gw.overrides.push({
      method: "PATCH",
      path: /^\/v1\/subscriptions\/[^/]+$/,
      respond: () =>
        new Response(JSON.stringify({ error: "generation", generation: 1 }), { status: 409 }),
    });
    const updated = await client.modify(settings.id, (cur) => ({ label: `${cur.label ?? "x"}!` }));
    expect(updated.label).toBe("x!");
    expect(updated.generation).toBe(2);
  });

  it("renews only the current subscription", async () => {
    const { settings } = await client.create(input());
    expect(await client.renew(settings.id)).toBe(gw.now + 2592000);
    const rec = await client.record(settings.id);
    await store.putRecord({ ...(rec as NonNullable<typeof rec>), retired: true });
    await expect(client.renew(settings.id)).rejects.toThrow("current");
  });

  it("replaces endpoints with bearer, falling back to NIP-98 on an origin change", async () => {
    const { settings } = await client.create(input());
    await client.replaceEndpoint(settings.id, {
      endpoint: "https://web.push.apple.com/send/new",
      keys: { p256dh: "BAAA", auth: "AAAA" },
    });
    expect(gw.seen.at(-1)).toMatchObject({ method: "PUT", auth: "bearer" });
    await client.replaceEndpoint(settings.id, {
      endpoint: "https://fcm.googleapis.com/fcm/send/x",
      keys: { p256dh: "BAAA", auth: "AAAA" },
    });
    expect(gw.seen.slice(-2).map((s) => s.auth)).toEqual(["bearer", "nip98"]);
  });

  it("deletes with the bearer token; a repeat (NIP-98) 404 rejects", async () => {
    const { settings } = await client.create(input());
    expect(await client.remove(settings.id)).toBe("deleted");
    expect(gw.seen.at(-1)).toMatchObject({ method: "DELETE", auth: "bearer" });
    expect(await client.record(settings.id)).toBeUndefined();
    // No local record: NIP-98, whose 404 cannot tell "already gone" from "not this account's".
    await expect(client.remove(settings.id)).rejects.toMatchObject({ status: 404 });
    expect(gw.seen.at(-1)).toMatchObject({ method: "DELETE", auth: "nip98" });
  });

  it("rotates tokens, suppresses, tests and reads diagnostics", async () => {
    const { settings } = await client.create(input());
    const before = (await client.record(settings.id))?.token;
    await client.rotateToken(settings.id);
    expect((await client.record(settings.id))?.token).not.toBe(before);
    await client.suppress(settings.id, ["a".repeat(64)]);
    await client.test(settings.id);
    expect((await client.diagnostics(settings.id)).readiness.public).toBe("ok");
  });

  it("surfaces error codes", async () => {
    const { settings } = await client.create(input());
    const stored = gw.subs.get(settings.id);
    if (stored) {
      stored.settings.status = "gone";
    }
    const e = await client.renew(settings.id).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NostrPushError);
    expect(e).toMatchObject({ status: 409, code: "gone" });
  });
});
