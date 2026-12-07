/** Issue #12: client gaps found in the first integration. */
import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleMetadata, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { SELECTED_KEY } from "@nostr-push/sw/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CreateInput,
  EndpointExistsError,
  hasWindowNostr,
  MemoryRecordStore,
  NostrPushClient,
  type NotificationRouting,
  type RoutingRecord,
  retryRetiredDeletes,
  TAP_TTL_SECONDS,
  tapKey,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

/** A signer that counts `getPublicKey` calls (each may open a login UI). */
const countingSigner = (sk: Uint8Array, pk: string) => {
  const s = {
    calls: 0,
    getPublicKey: async () => {
      s.calls++;
      return pk;
    },
    signEvent: async (t: Parameters<Nip07Signer["signEvent"]>[0]) => finalizeEvent(t, sk),
  };
  return s;
};
const API = "https://push.example.com/v1";
const E1 = "https://web.push.apple.com/send/one";
const E2 = "https://web.push.apple.com/send/two";

let gw: MockGateway;
let store: MemoryRecordStore;
let alice: ReturnType<typeof countingSigner>;
let bob: ReturnType<typeof countingSigner>;

const clientFor = (
  signer: Nip07Signer,
  over: Partial<ConstructorParameters<typeof NostrPushClient>[0]> = {},
) =>
  new NostrPushClient({
    gateway: gw.origin,
    store,
    signer,
    fetch: gw.fetch,
    now: () => gw.now,
    ...over,
  });

const input = (endpoint: string, over: Partial<CreateInput> = {}): CreateInput => ({
  subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
  ...over,
});

const records = async () => (await store.listRecords()).sort((a, b) => a.sub.localeCompare(b.sub));

/** Creates a subscription at the gateway through a separate store and copies its record here. */
const createElsewhere = async (signer: Nip07Signer, endpoint: string): Promise<RoutingRecord> => {
  const other = new MemoryRecordStore();
  const c = new NostrPushClient({ gateway: gw.origin, store: other, signer, fetch: gw.fetch });
  const { settings } = await c.create(input(endpoint));
  const r = (await other.getRecord(API, settings.id, await signer.getPublicKey())) as RoutingRecord;
  await store.putRecord(r);
  return r;
};

beforeEach(() => {
  gw = new MockGateway();
  store = new MemoryRecordStore();
  alice = countingSigner(TEST_SECRET_KEYS.alice, TEST_PUBKEYS.alice);
  bob = countingSigner(TEST_SECRET_KEYS.bob, TEST_PUBKEYS.bob);
});

describe("G1: bearer operations are keyed by the stored record", () => {
  it("removes another account's subscription with its own token, without the signer", async () => {
    const a = await clientFor(alice).create(input(E1));
    const b = await clientFor(bob).create(input(E1));
    const asBob = clientFor(bob);
    bob.calls = 0;
    expect(await asBob.remove(a.settings.id)).toBe("deleted");
    expect(bob.calls).toBe(0);
    expect(gw.seen.at(-1)).toMatchObject({
      method: "DELETE",
      path: `/v1/subscriptions/${a.settings.id}`,
      auth: "bearer",
    });
    expect(gw.subs.has(a.settings.id)).toBe(false);
    expect(gw.subs.has(b.settings.id)).toBe(true);
    expect((await records()).map((r) => r.to)).toEqual([TEST_PUBKEYS.bob]);
  });

  it("renews, rotates, tests, suppresses and reads diagnostics without the signer", async () => {
    const a = await clientFor(alice).create(input(E1));
    const asBob = clientFor(bob);
    bob.calls = 0;
    await asBob.renew(a.settings.id);
    await asBob.rotateToken(a.settings.id);
    await asBob.test(a.settings.id);
    await asBob.suppress(a.settings.id, ["a".repeat(64)]);
    await asBob.updateLists(a.settings.id, []);
    await asBob.activate(a.settings.id, "code");
    await asBob.diagnostics(a.settings.id);
    expect(await asBob.record(a.settings.id)).toMatchObject({ to: TEST_PUBKEYS.alice });
    expect(bob.calls).toBe(0);
    expect(gw.seen.slice(-7).every((s) => s.auth === "bearer")).toBe(true);
  });

  it("reports a bearer 404 as not_found and drops the local record", async () => {
    const { settings } = await clientFor(alice).create(input(E1));
    gw.subs.delete(settings.id);
    expect(await clientFor(alice).remove(settings.id)).toBe("not_found");
    expect(await store.listRecords()).toEqual([]);
  });

  it("rejects a NIP-98 404 and keeps the local record", async () => {
    const { settings } = await clientFor(alice).create(input(E1));
    gw.subs.delete(settings.id);
    await expect(clientFor(alice).remove(settings.id, { auth: "nip98" })).rejects.toMatchObject({
      status: 404,
    });
    expect(await store.listRecords()).toHaveLength(1);
  });
});

describe("G2: create retires earlier records of the account", () => {
  it("retires and deletes the previous record (own token); stores endpoint and key", async () => {
    const c = clientFor(alice);
    const first = await c.create(input(E1));
    const second = await c.create(input(E2));
    expect(second.retired).toEqual([first.settings.id]);
    expect(gw.subs.has(first.settings.id)).toBe(false);
    const del = gw.seen.find((s) => s.method === "DELETE");
    expect(del).toMatchObject({ path: `/v1/subscriptions/${first.settings.id}`, auth: "bearer" });
    expect(await records()).toEqual([
      expect.objectContaining({
        sub: second.settings.id,
        retired: false,
        endpoint: E2,
        vapidPublicKey: sampleMetadata.vapid_public_key,
      }),
    ]);
  });

  it("leaves other accounts and other gateways alone", async () => {
    const elsewhere: RoutingRecord = {
      gateway: "https://other.example.com/v1",
      sub: "elsewhere",
      to: TEST_PUBKEYS.alice,
      token: "t",
      retired: false,
      createdAt: 1,
    };
    await store.putRecord(elsewhere);
    const b = await clientFor(bob).create(input(E1));
    const a = await clientFor(alice).create(input(E1));
    expect(a.retired).toEqual([]);
    expect((await records()).map((r) => [r.sub, r.retired])).toEqual(
      [
        ["elsewhere", false],
        [a.settings.id, false],
        [b.settings.id, false],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  });

  it("retires duplicate records of 0.1.0 that carry no endpoint", async () => {
    const old1 = await createElsewhere(alice, "https://web.push.apple.com/send/old1");
    const old2 = await createElsewhere(alice, "https://web.push.apple.com/send/old2");
    for (const r of [old1, old2]) {
      const { endpoint: _e, vapidPublicKey: _k, ...legacy } = r;
      await store.putRecord(legacy);
    }
    const r = await clientFor(alice).create(input(E1));
    expect(r.retired.sort()).toEqual([old1.sub, old2.sub].sort());
    expect((await records()).map((x) => x.sub)).toEqual([r.settings.id]);
    expect(gw.subs.size).toBe(1);
  });

  it("a failing delete never fails the create; the record stays retired", async () => {
    const c = clientFor(alice);
    const first = await c.create(input(E1));
    gw.overrides.push({
      method: "DELETE",
      path: /^\/v1\/subscriptions\/[^/]+$/,
      respond: () => new Response(null, { status: 500 }),
    });
    const second = await c.create(input(E2));
    expect(second.retired).toEqual([first.settings.id]);
    expect((await c.record(first.settings.id))?.retired).toBe(true);
    expect(await retryRetiredDeletes(store, gw.fetch)).toBe(0);
  });

  it("two creates running at once never retire each other", async () => {
    const old = await clientFor(alice).create(input("https://web.push.apple.com/send/old"));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    const slow: typeof fetch = async (i, init) => {
      if (!held && init?.method === "POST" && String(i).endsWith("/v1/subscriptions")) {
        held = true;
        await gate;
      }
      return gw.fetch(i, init);
    };
    const first = clientFor(alice, { fetch: slow }).create(input(E1));
    await new Promise((r) => setTimeout(r, 10));
    const second = await clientFor(alice).create(input(E2));
    release();
    const one = await first;
    expect(second.retired).toEqual([old.settings.id]);
    expect(one.retired).not.toContain(second.settings.id);
    const live = (await records()).filter((r) => !r.retired).map((r) => r.sub);
    expect(live.sort()).toEqual([one.settings.id, second.settings.id].sort());
  });
});

describe("G3: replaceEndpoint and 409 endpoint_exists", () => {
  const exists = (id: string) => () =>
    new Response(JSON.stringify({ error: "endpoint_exists", id }), { status: 409 });

  it("drops the replaced subscription when the other one is known here", async () => {
    const x = await createElsewhere(alice, E1);
    const y = await createElsewhere(alice, E2);
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists(y.sub) });
    const e = await clientFor(alice)
      .replaceEndpoint(x.sub, input(E2).subscription)
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(EndpointExistsError);
    expect(e).toMatchObject({
      status: 409,
      code: "endpoint_exists",
      existingId: y.sub,
      removed: true,
    });
    expect(gw.subs.has(x.sub)).toBe(false);
    expect((await records()).map((r) => r.sub)).toEqual([y.sub]);
  });

  it("keeps and flags it when the other one is unknown here", async () => {
    const x = await createElsewhere(alice, E1);
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists("unknown") });
    await expect(
      clientFor(alice).replaceEndpoint(x.sub, input(E2).subscription),
    ).rejects.toMatchObject({ existingId: "unknown", removed: false });
    expect(gw.seen.some((s) => s.method === "DELETE")).toBe(false);
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
  });

  it("handles the 409 on the NIP-98 retry path too", async () => {
    const x = await createElsewhere(alice, E1);
    const y = await createElsewhere(alice, E2);
    gw.overrides.push({
      method: "PUT",
      path: /\/endpoint$/,
      respond: () =>
        new Response(JSON.stringify({ error: "origin_change_requires_nip98" }), { status: 401 }),
    });
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists(y.sub) });
    // The peer takes the endpoint with its own token (proving it is live).
    gw.overrides.push({
      method: "PUT",
      path: new RegExp(`/${y.sub}/endpoint$`),
      respond: () =>
        new Response(JSON.stringify({ status: "active", expires_at: 1 }), { status: 200 }),
    });
    await expect(
      clientFor(alice).replaceEndpoint(
        x.sub,
        input("https://fcm.googleapis.com/fcm/send/z").subscription,
      ),
    ).rejects.toMatchObject({ existingId: y.sub, removed: true });
  });

  it("does not drop anything without a local record (NIP-98)", async () => {
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists("y") });
    await expect(
      clientFor(alice).replaceEndpoint("x", input(E2).subscription, { auth: "nip98" }),
    ).rejects.toMatchObject({ removed: false });
  });

  it("stores the new endpoint and key on success", async () => {
    const c = clientFor(alice);
    const { settings } = await c.create(input(E1));
    await c.replaceEndpoint(settings.id, input(E2).subscription);
    expect(await c.record(settings.id)).toMatchObject({ endpoint: E2, endpointNeedsUpdate: false });
  });

  it("reconcile re-creates when the other subscription is unknown here", async () => {
    const x = await createElsewhere(alice, E1);
    await store.putRecord({ ...x, endpointNeedsUpdate: true });
    // The gateway already holds E2 for alice under another id this device never stored.
    const yOnGateway = await new NostrPushClient({
      gateway: gw.origin,
      store: new MemoryRecordStore(),
      signer: alice,
      fetch: gw.fetch,
    }).create(input(E2));
    gw.overrides.push({
      method: "PUT",
      path: /\/endpoint$/,
      respond: exists(yOnGateway.settings.id),
    });
    const out = await clientFor(alice).reconcile({ subscription: input(E2).subscription });
    expect(out).toMatchObject({
      repaired: [yOnGateway.settings.id],
      removed: [x.sub],
      failed: [],
      failures: [],
    });
    expect((await records()).map((r) => [r.sub, r.endpoint])).toEqual([
      [yOnGateway.settings.id, E2],
    ]);
    expect(gw.subs.has(x.sub)).toBe(false);
  });

  it("reconcile never re-creates with a signer of another account", async () => {
    const x = await createElsewhere(alice, E1);
    await store.putRecord({ ...x, endpointNeedsUpdate: true });
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists("unknown") });
    const posts = () => gw.seen.filter((s) => s.method === "POST").length;
    const before = posts();
    const out = await clientFor(bob).reconcile({
      pubkey: TEST_PUBKEYS.alice,
      subscription: input(E2).subscription,
    });
    expect(posts()).toBe(before);
    expect(out).toMatchObject({ repaired: [], removed: [], failed: [] });
    expect(out.failures).toEqual([
      {
        id: x.sub,
        stage: "repair",
        status: 409,
        code: "endpoint_exists",
        error: expect.any(Error),
      },
    ]);
    expect([...gw.subs.values()].some((v) => v.pubkey === TEST_PUBKEYS.bob)).toBe(false);
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
  });

  it("reconcile skips records its own re-create retired, newest first", async () => {
    const x1 = await createElsewhere(alice, "https://web.push.apple.com/send/old1");
    const x2 = await createElsewhere(alice, "https://web.push.apple.com/send/old2");
    const due = gw.now - 90000;
    await store.putRecord({ ...x1, createdAt: 100, lastRenewAt: due, endpointNeedsUpdate: true });
    await store.putRecord({ ...x2, createdAt: 200, lastRenewAt: due, endpointNeedsUpdate: true });
    const y = await new NostrPushClient({
      gateway: gw.origin,
      store: new MemoryRecordStore(),
      signer: alice,
      fetch: gw.fetch,
    }).create(input(E2));
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists(y.settings.id) });
    const puts: string[] = [];
    const watching: typeof fetch = (i, init) => {
      if (init?.method === "PUT") {
        puts.push(String(i));
      }
      return gw.fetch(i, init);
    };
    const out = await clientFor(alice, { fetch: watching }).reconcile({
      subscription: input(E2).subscription,
    });
    // The newer record is repaired first; the re-create retires both, and the older one is
    // then skipped instead of failing.
    expect(puts).toEqual([`${API}/subscriptions/${x2.sub}/endpoint`]);
    expect(out.failed).toEqual([]);
    expect(out.failures).toEqual([]);
    expect(out.repaired).toEqual([y.settings.id]);
    expect([...out.removed].sort()).toEqual([x1.sub, x2.sub].sort());
    expect((await records()).map((r) => r.sub)).toEqual([y.settings.id]);
  });

  it("reconcile reports a dropped subscription in removed, not failed", async () => {
    const x = await createElsewhere(alice, E1);
    const y = await createElsewhere(alice, E2);
    await store.putRecord({ ...x, endpointNeedsUpdate: true });
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists(y.sub) });
    const out = await clientFor(alice).reconcile({ subscription: input(E2).subscription });
    expect(out.removed).toEqual([x.sub]);
    expect(out.failed).toEqual([]);
  });
});

describe("G4: VAPID keys are sent unpadded", () => {
  it("normalises a padded metadata key", async () => {
    gw = new MockGateway("https://push.example.com", {
      vapid_public_key: `${sampleMetadata.vapid_public_key}=`,
    });
    const c = clientFor(alice);
    const { settings } = await c.create(input(E1));
    expect(gw.seen.find((s) => s.method === "POST")?.body).toMatchObject({
      vapid_public_key: sampleMetadata.vapid_public_key,
    });
    expect(await store.getValue(SELECTED_KEY)).toMatchObject({
      vapidPublicKey: sampleMetadata.vapid_public_key,
    });
    await c.replaceEndpoint(settings.id, input(E2).subscription, {
      vapidPublicKey: `${sampleMetadata.vapid_public_key}=`,
    });
    expect(gw.seen.at(-1)?.body).toMatchObject({
      vapid_public_key: sampleMetadata.vapid_public_key,
    });
  });
});

describe("G6: reconcile results", () => {
  it("reports status and code per failure", async () => {
    const c = clientFor(alice);
    const { settings } = await c.create(input(E1));
    const rec = (await c.record(settings.id)) as RoutingRecord;
    await store.putRecord({ ...rec, lastRenewAt: gw.now - 90000 });
    (gw.subs.get(settings.id) as { settings: { status: string } }).settings.status = "gone";
    const out = await c.reconcile();
    expect(out.failed).toEqual([settings.id]);
    expect(out.failures).toEqual([
      { id: settings.id, stage: "renew", status: 409, code: "gone", error: expect.any(Error) },
    ]);
  });

  it("skips the signer when the app passes the account", async () => {
    const { settings } = await clientFor(alice).create(input(E1));
    const rec = (await store.listRecords())[0] as RoutingRecord;
    await store.putRecord({ ...rec, lastRenewAt: gw.now - 90000 });
    alice.calls = 0;
    const out = await clientFor(alice).reconcile({ pubkey: TEST_PUBKEYS.alice });
    expect(out.renewed).toEqual([settings.id]);
    expect(alice.calls).toBe(0);
  });

  it("backfills the endpoint of a single 0.1.0 record", async () => {
    const x = await createElsewhere(alice, E1);
    const { endpoint: _e, vapidPublicKey: _k, ...legacy } = x;
    await store.putRecord(legacy);
    await store.setValue(SELECTED_KEY, { api: API, origin: gw.origin, vapidPublicKey: "BAAA" });
    await clientFor(alice).reconcile({ subscription: input(E1).subscription });
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      endpoint: E1,
      vapidPublicKey: "BAAA",
    });
  });
});

describe("G8: tap exports", () => {
  it("re-exports tapKey, TAP_TTL_SECONDS and NotificationRouting", () => {
    const routing: NotificationRouting = { gateway: null, sub: null, to: null, type: "generic" };
    expect(routing.type).toBe("generic");
    expect(tapKey("abc")).toBe("tap\nabc");
    expect(TAP_TTL_SECONDS).toBe(7 * 86400);
  });
});

describe("G9: prompt-free signer presence", () => {
  const g = globalThis as { nostr?: unknown };
  afterEach(() => {
    delete g.nostr;
  });

  it("detects window.nostr without calling it", () => {
    expect(hasWindowNostr()).toBe(false);
    let called = false;
    g.nostr = {
      getPublicKey: () => {
        called = true;
        throw new Error("would prompt");
      },
    };
    expect(hasWindowNostr()).toBe(true);
    expect(called).toBe(false);
    g.nostr = { signEvent: () => undefined };
    expect(hasWindowNostr()).toBe(false);
  });
});

describe("G10: timeouts and AbortSignal", () => {
  const never: typeof fetch = () => new Promise<Response>(() => {});

  it("a hanging metadata request rejects after timeoutMs", async () => {
    const c = clientFor(alice, { fetch: never, timeoutMs: 30 });
    await expect(c.metadata()).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("an aborted per-call or client-wide signal rejects", async () => {
    const c = clientFor(alice, { fetch: never });
    const ctl = new AbortController();
    const p = c.metadata(true, { signal: ctl.signal });
    ctl.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
    const life = new AbortController();
    life.abort();
    await expect(clientFor(alice, { signal: life.signal }).metadata()).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("aborts before NIP-98 signing, which is itself not timed", async () => {
    const slowSigner: Nip07Signer = {
      getPublicKey: alice.getPublicKey,
      signEvent: async (t) => {
        await new Promise((r) => setTimeout(r, 60));
        return finalizeEvent(t, TEST_SECRET_KEYS.alice);
      },
    };
    const c = clientFor(slowSigner, { timeoutMs: 30 });
    expect((await c.create(input(E1))).created).toBe(true);
    let signed = 0;
    const counting: Nip07Signer = {
      getPublicKey: alice.getPublicKey,
      signEvent: async (t) => {
        signed++;
        return finalizeEvent(t, TEST_SECRET_KEYS.alice);
      },
    };
    const cc = clientFor(counting);
    await cc.metadata();
    await expect(cc.list({ signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(signed).toBe(0);
  });

  it("retryRetiredDeletes gives up on a hanging DELETE", async () => {
    await store.putRecord({
      gateway: API,
      sub: "s",
      to: TEST_PUBKEYS.alice,
      token: "t",
      retired: true,
      createdAt: 1,
    });
    expect(await retryRetiredDeletes(store, never, { timeoutMs: 30 })).toBe(1);
    expect(await retryRetiredDeletes(store, never, { signal: AbortSignal.abort() })).toBe(1);
  });
});
