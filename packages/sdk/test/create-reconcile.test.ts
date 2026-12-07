/** Issue #16: create() after the record is stored. */
import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleContactList, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CreateInput,
  MemoryRecordStore,
  NostrPushClient,
  NostrPushError,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const E1 = "https://web.push.apple.com/send/one";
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
    // The record holds the new (only working) token.
    const rec = await client.record(r.settings.id);
    expect(rec?.token).toBe(gw.subs.get(r.settings.id)?.token);
    expect(r.settings.preferences.categories).not.toContain("dm");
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
  });
});
