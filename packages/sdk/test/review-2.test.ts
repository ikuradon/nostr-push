/** PR #15 review 2: signer binding, live collision peer, cancellation before side effects. */
import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleContactList, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { SELECTED_KEY } from "@nostr-push/sw/store";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CreateInput,
  EndpointExistsError,
  MemoryRecordStore,
  NostrPushClient,
  type RoutingRecord,
  SignerMismatchError,
  switchGateway,
} from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const API = "https://push.example.com/v1";
const E1 = "https://web.push.apple.com/send/one";
const E2 = "https://web.push.apple.com/send/two";

const signer = (sk: Uint8Array, pk: string): Nip07Signer => ({
  getPublicKey: async () => pk,
  signEvent: async (t) => finalizeEvent(t, sk),
});
const alice = signer(TEST_SECRET_KEYS.alice, TEST_PUBKEYS.alice);
/** Claims alice, signs as bob (the signer switched accounts after the lookup). */
const switched: Nip07Signer = {
  getPublicKey: async () => TEST_PUBKEYS.alice,
  signEvent: async (t) => finalizeEvent(t, TEST_SECRET_KEYS.bob),
};

let gw: MockGateway;
let store: MemoryRecordStore;
let posts: number;
let fetchFn: typeof fetch;

const client = (s: Nip07Signer, over: { signal?: AbortSignal } = {}) =>
  new NostrPushClient({ gateway: gw.origin, store, signer: s, fetch: fetchFn, ...over });
const input = (endpoint: string, over: Partial<CreateInput> = {}): CreateInput => ({
  subscription: { endpoint, keys: { p256dh: "BAAA", auth: "AAAA" } },
  ...over,
});
const createElsewhere = async (endpoint: string): Promise<RoutingRecord> => {
  const other = new MemoryRecordStore();
  const c = new NostrPushClient({
    gateway: gw.origin,
    store: other,
    signer: alice,
    fetch: gw.fetch,
  });
  const { settings } = await c.create(input(endpoint));
  const r = (await other.getRecord(API, settings.id, TEST_PUBKEYS.alice)) as RoutingRecord;
  await store.putRecord(r);
  return r;
};
const exists = (id: string) => () =>
  new Response(JSON.stringify({ error: "endpoint_exists", id }), { status: 409 });

beforeEach(() => {
  gw = new MockGateway();
  store = new MemoryRecordStore();
  posts = 0;
  fetchFn = (i, init) => {
    if (init?.method === "POST" && String(i).endsWith("/v1/subscriptions")) {
      posts++;
    }
    return gw.fetch(i, init);
  };
});

describe("create is bound to one account", () => {
  it("refuses a POST signed by another account: no POST, no store writes", async () => {
    const { settings } = await client(alice).create(input(E1));
    const before = await store.listRecords();
    const selected = await store.getValue(SELECTED_KEY);
    posts = 0;
    await expect(client(switched).create(input(E2))).rejects.toBeInstanceOf(SignerMismatchError);
    expect(posts).toBe(0);
    expect(await store.listRecords()).toEqual(before);
    expect(await store.getValue(SELECTED_KEY)).toEqual(selected);
    expect(await store.listValues("create\n")).toEqual([]);
    expect(gw.subs.has(settings.id)).toBe(true);
    expect([...gw.subs.values()].some((v) => v.pubkey === TEST_PUBKEYS.bob)).toBe(false);
  });

  it("checks the 413 retry too", async () => {
    gw.maxBodyBytes = 600;
    let signs = 0;
    const late: Nip07Signer = {
      getPublicKey: async () => TEST_PUBKEYS.alice,
      signEvent: async (t) =>
        finalizeEvent(t, signs++ === 0 ? TEST_SECRET_KEYS.alice : TEST_SECRET_KEYS.bob),
    };
    await expect(
      client(late).create(input(E1, { lists: [sampleContactList(1), sampleContactList(2)] })),
    ).rejects.toBeInstanceOf(SignerMismatchError);
    expect(posts).toBe(1);
    expect(await store.listRecords()).toEqual([]);
    expect(gw.subs.size).toBe(0);
  });

  it("reconcile's re-create is bound to the record's account", async () => {
    const x = await createElsewhere(E1);
    await store.putRecord({ ...x, endpointNeedsUpdate: true });
    gw.overrides.push({ method: "PUT", path: /\/endpoint$/, respond: exists("unknown") });
    posts = 0;
    const out = await client(switched).reconcile({ subscription: input(E2).subscription });
    expect(posts).toBe(0);
    expect(out.repaired).toEqual([]);
    expect(out.failures).toEqual([
      {
        id: x.sub,
        stage: "repair",
        status: 409,
        code: "endpoint_exists",
        error: expect.any(SignerMismatchError),
      },
    ]);
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
  });
});

describe("endpoint_exists needs a live peer", () => {
  it("keeps the replaced subscription when the local peer has expired", async () => {
    const x = await createElsewhere(E1);
    const y = await createElsewhere(E2);
    gw.subs.delete(y.sub); // expired and collected (or otherwise gone) at the gateway
    gw.overrides.push({
      method: "PUT",
      path: new RegExp(`/${x.sub}/endpoint$`),
      respond: exists(y.sub),
    });
    const e = await client(alice)
      .replaceEndpoint(x.sub, input(E2).subscription)
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(EndpointExistsError);
    expect(e).toMatchObject({ existingId: y.sub, removed: false });
    expect(gw.subs.has(x.sub)).toBe(true);
    expect(await store.getRecord(API, x.sub, TEST_PUBKEYS.alice)).toMatchObject({
      retired: false,
      endpointNeedsUpdate: true,
    });
  });

  it("reconcile then takes the re-create path", async () => {
    const x = await createElsewhere(E1);
    const y = await createElsewhere(E2);
    await store.putRecord({ ...x, endpointNeedsUpdate: true });
    gw.subs.delete(y.sub);
    gw.overrides.push({
      method: "PUT",
      path: new RegExp(`/${x.sub}/endpoint$`),
      respond: exists(y.sub),
    });
    const out = await client(alice).reconcile({ subscription: input(E2).subscription });
    expect(out.failed).toEqual([]);
    expect(out.repaired).toHaveLength(1);
    const created = out.repaired[0] as string;
    expect(gw.subs.get(created)?.endpoint).toBe(E2);
    expect((await store.listRecords()).filter((r) => !r.retired).map((r) => r.sub)).toEqual([
      created,
    ]);
  });
});

describe("cancellation before side effects", () => {
  it("a pre-aborted create with cached metadata never asks the signer or selects", async () => {
    let calls = 0;
    const counting: Nip07Signer = {
      getPublicKey: async () => {
        calls++;
        return TEST_PUBKEYS.alice;
      },
      signEvent: alice.signEvent,
    };
    const c = client(counting);
    await c.metadata();
    await store.setValue(SELECTED_KEY, { api: "https://other.example.com/v1", origin: "x" });
    await expect(c.create(input(E1), { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    const life = new AbortController();
    const c2 = client(counting, { signal: life.signal });
    await c2.metadata();
    life.abort();
    await expect(c2.create(input(E1))).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(0);
    expect(await store.getValue(SELECTED_KEY)).toEqual({
      api: "https://other.example.com/v1",
      origin: "x",
    });
    expect(await store.listValues("create\n")).toEqual([]);
    expect(posts).toBe(0);
  });

  it("switchGateway does not release the endpoint when aborted during the store read", async () => {
    const oldGw = new MockGateway("https://old.example.com");
    const newGw = new MockGateway("https://new.example.com");
    const route: typeof fetch = (i, init) =>
      String(i).startsWith(oldGw.origin) ? oldGw.fetch(i, init) : newGw.fetch(i, init);
    await new NostrPushClient({ gateway: oldGw.origin, store, signer: alice, fetch: route }).create(
      input(E1),
    );
    const ctl = new AbortController();
    let armed = false;
    const list = store.listRecords.bind(store);
    store.listRecords = async () => {
      const out = await list();
      if (armed) {
        ctl.abort(new Error("left the page"));
      }
      return out;
    };
    let obtained = false;
    await expect(
      switchGateway({
        gateway: newGw.origin,
        accounts: [{ signer: alice }],
        store,
        fetch: route,
        signal: ctl.signal,
        confirm: async () => {
          armed = true;
          return true;
        },
        obtainEndpoint: async () => {
          obtained = true;
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow("left the page");
    expect(obtained).toBe(false);
    expect(oldGw.subs.size).toBe(1);
  });
});
