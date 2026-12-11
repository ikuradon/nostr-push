/** Private mutes in the managed API (`setPrivateMutes`, design 263 §5). Keys are generated here. */
import { finalizeEvent } from "@nostr-push/protocol";
import { PRIVATE_MUTES_STATEMENTS } from "@nostr-push/sdk/manager";
import {
  createFakeGateway,
  createTestPush,
  type FakeGateway,
  fakeSigner,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { MemoryRecordStore, NostrPushClient, switchGateway } from "../src/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const ONE = /^\/v1\/subscriptions\/[^/]+$/;
const ACK = { operatorReads: true } as const;

const pk = () => getPublicKey(generateSecretKey());
const [M1, M2, M3] = [pk(), pk(), pk()];

/** A FakeGateway with private mutes and its own throwaway key. */
const gatewayWithMutes = (origin?: string): FakeGateway & { sk: Uint8Array } => {
  const sk = generateSecretKey();
  const gateway = createFakeGateway({
    ...(origin ? { origin } : {}),
    privateMutes: {
      pubkey: getPublicKey(sk),
      decrypt: (payload, sender) => decrypt(payload, getConversationKey(sk, sender)),
    },
  });
  return Object.assign(gateway, { sk });
};

/** A fake signer with NIP-44 encrypt, counting encryptions. */
const nip44Signer = () => {
  const sk = generateSecretKey();
  const counts = { encrypt: 0 };
  const signer = Object.assign(fakeSigner({ secretKey: sk }), {
    nip44: {
      encrypt: async (to: string, text: string) => {
        counts.encrypt++;
        return encrypt(text, getConversationKey(sk, to));
      },
    },
  });
  return { signer, counts, sk };
};

const setup = async (opts: { gateway?: FakeGateway; enable?: boolean } = {}) => {
  const gateway = opts.gateway ?? gatewayWithMutes();
  const s = nip44Signer();
  const t = createTestPush({ gateway, signer: s.signer });
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  if (opts.enable !== false) {
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
  }
  return { t, ...s, gateway };
};

const subId = (t: TestPush) => t.push.state.applied?.id as string;
const patches = (t: TestPush) =>
  t.gateway.bodies("PATCH", ONE) as { private_mutes?: string | null }[];

describe("setPrivateMutes", () => {
  it("statements and gateway info", async () => {
    expect(PRIVATE_MUTES_STATEMENTS.map((s) => s.id)).toEqual(["operatorReads", "onlyPubkeys"]);
    const { t } = await setup();
    expect(t.push.state.gateway?.privateMutes).toBe(true);
    expect(t.push.state.privateMutes).toEqual({
      on: false,
      held: false,
      stale: false,
      clearing: false,
    });
  });

  it("throws TypeError for bad tags or a bad ack", async () => {
    const { t } = await setup({ enable: false });
    for (const bad of [{}, "x", [["p", 1]], ["p", M1], [null]]) {
      expect(() => t.push.setPrivateMutes(bad as never, ACK)).toThrow(TypeError);
    }
    expect(() => t.push.setPrivateMutes([], { operatorReads: false } as never)).toThrow(TypeError);
    expect(() => t.push.setPrivateMutes([], {} as never)).toThrow(TypeError);
  });

  it("opt-in with ack: only valid p tags, encrypted to the gateway pubkey; the same list again sends nothing", async () => {
    const { t, counts, gateway } = await setup();
    const prompts = t.signer.prompts;
    const r = await t.push.setPrivateMutes(
      [
        ["p", M1, "wss://relay.example.com", "pet"],
        ["word", "spoiler"],
        ["p", "zz"],
        ["p", M1],
        ["p", M2],
        ["t", "x"],
      ],
      ACK,
    );
    expect(r.ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toEqual([M1, M2]);
    expect(counts.encrypt).toBe(1);
    // Read + PATCH (NIP-98).
    expect(t.signer.prompts - prompts).toBe(2);
    expect(t.push.state.privateMutes).toEqual({
      on: true,
      held: true,
      stale: false,
      clearing: false,
    });
    // The plaintext never goes on the wire, and no list or tag is stored.
    const payload = patches(t).at(-1)?.private_mutes as string;
    expect(payload).not.toContain(M1);
    const stored = JSON.stringify(await t.store.getValue("manager\nstate"));
    expect(stored).not.toContain(M1);
    expect(stored).not.toContain("spoiler");
    // Again, also without ack (already on): nothing sent, no prompt.
    const n = patches(t).length;
    const again = await t.push.setPrivateMutes(
      [
        ["p", M2],
        ["p", M1],
      ].reverse(),
    );
    expect(again).toMatchObject({ ok: true, value: null });
    expect(patches(t).length).toBe(n);
    expect(counts.encrypt).toBe(1);
    // A changed list without ack: sent (opted in for this gateway).
    expect((await t.push.setPrivateMutes([["p", M3]])).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toEqual([M3]);
  });

  it("without ack and not opted in: refused notOptedIn, nothing stored or sent", async () => {
    const { t } = await setup();
    const before = await t.store.getValue("manager\nstate");
    const n = t.gateway.seen.length;
    const r = await t.push.setPrivateMutes([["p", M1]]);
    expect(r).toMatchObject({ ok: false, reason: "refused", detail: "notOptedIn" });
    expect(t.gateway.seen.length).toBe(n);
    expect(await t.store.getValue("manager\nstate")).toEqual(before);
  });

  it("a gateway without private mutes: notOffered (but null is never refused)", async () => {
    const { t } = await setup({ gateway: createFakeGateway() });
    expect(t.push.state.gateway?.privateMutes).toBe(false);
    expect(await t.push.setPrivateMutes([["p", M1]], ACK)).toMatchObject({
      ok: false,
      detail: "notOffered",
    });
    expect((await t.push.setPrivateMutes(null)).ok).toBe(true);
  });

  it("over the NIP-44 limit: tooLarge before any prompt", async () => {
    const { t, counts } = await setup();
    const prompts = t.signer.prompts;
    const many = Array.from({ length: 1000 }, () => ["p", pk()]);
    expect(await t.push.setPrivateMutes(many, ACK)).toMatchObject({
      ok: false,
      detail: "tooLarge",
    });
    expect(counts.encrypt).toBe(0);
    expect(t.signer.prompts).toBe(prompts);
  });

  it("a signer without nip44: signerUnavailable / noNip44", async () => {
    const gateway = gatewayWithMutes();
    const t = createTestPush({ gateway });
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(await t.push.setPrivateMutes([["p", M1]], ACK)).toMatchObject({
      ok: false,
      reason: "signerUnavailable",
      detail: "noNip44",
    });
    expect(t.push.state.privateMutes).toMatchObject({ on: true, stale: true });
  });

  it("null clears at the gateway and turns it off; a failed clear stays clearing until repair", async () => {
    const { t, gateway } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    gateway.failNext({ status: 503 }, { method: "PATCH" });
    const r = await t.push.setPrivateMutes(null);
    expect(r.ok).toBe(false);
    expect(t.push.state.privateMutes).toEqual({
      on: false,
      held: true,
      stale: false,
      clearing: true,
    });
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
    expect((await t.push.repair()).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toBeNull();
    expect(t.push.state.privateMutes).toEqual({
      on: false,
      held: false,
      stale: false,
      clearing: false,
    });
    expect(patches(t).at(-1)?.private_mutes).toBeNull();
    // Off now: an update without ack is refused.
    expect(await t.push.setPrivateMutes([["p", M1]])).toMatchObject({ detail: "notOptedIn" });
  });

  it("a repeated null retries a failed clear; opting in again drops the pending clear", async () => {
    const { t, gateway } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    gateway.failNext({ status: 503 }, { method: "PATCH" });
    await t.push.setPrivateMutes(null);
    expect((await t.push.setPrivateMutes(null)).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toBeNull();
    gateway.failNext({ status: 503 }, { method: "PATCH" });
    await t.push.setPrivateMutes([["p", M2]], ACK);
    gateway.failNext({ status: 503 }, { method: "PATCH" });
    await t.push.setPrivateMutes(null);
    expect(t.push.state.privateMutes?.clearing).toBe(true);
    expect((await t.push.setPrivateMutes([["p", M3]], ACK)).ok).toBe(true);
    expect(t.push.state.privateMutes).toEqual({
      on: true,
      held: true,
      stale: false,
      clearing: false,
    });
    expect((await t.push.repair()).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toEqual([M3]);
  });

  it("while off: stored, then carried in the enable create (one encrypt, no extra PATCH)", async () => {
    const { t, counts, gateway } = await setup({ enable: false });
    expect(await t.push.setPrivateMutes([["p", M1]], ACK)).toMatchObject({ ok: true, value: null });
    expect(t.gateway.seen.some((s) => s.method !== "GET")).toBe(false);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const body = t.gateway.bodies("POST", CREATE).at(-1) as { private_mutes?: string };
    expect(typeof body.private_mutes).toBe("string");
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
    expect(counts.encrypt).toBe(1);
    expect(patches(t)).toHaveLength(0);
    expect(t.push.state.privateMutes).toEqual({
      on: true,
      held: true,
      stale: false,
      clearing: false,
    });
  });

  it("an encrypt refused during enable: created without, stale", async () => {
    const { t, signer } = await setup({ enable: false });
    await t.push.setPrivateMutes([["p", M1]], ACK);
    signer.nip44.encrypt = async () => {
      throw new Error("declined");
    };
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.push.state.privateMutes).toMatchObject({ on: true, held: false, stale: true });
  });

  it("an encrypt that throws at once (no NIP-44 in the extension): enable and the call still settle", async () => {
    const { t, signer } = await setup({ enable: false });
    await t.push.setPrivateMutes([["p", M1]], ACK);
    signer.nip44.encrypt = () => {
      throw new Error("signer has no nip44");
    };
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.push.state.privateMutes).toMatchObject({ on: true, stale: true });
    expect((await t.push.setPrivateMutes([["p", M1]])).ok).toBe(false);
    expect(patches(t)).toHaveLength(0);
  });

  it("a gateway refusing the carried list (400): created without it, stale", async () => {
    const { t, gateway } = await setup({ enable: false });
    await t.push.setPrivateMutes(
      [
        ["p", M1],
        ["p", M2],
      ],
      ACK,
    );
    gateway.meta.limits = { ...gateway.meta.limits, max_mute_entries: 1 };
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(2);
    expect(gateway.privateMutes(subId(t))).toBeNull();
    expect(t.push.state.privateMutes).toMatchObject({ on: true, held: false, stale: true });
  });

  it("a PATCH applied with its response lost: emptying the list still clears at the gateway", async () => {
    const { t, gateway } = await setup();
    await t.push.setPrivateMutes([["word", "x"]], ACK);
    gateway.failNext("loseResponse", { method: "PATCH" });
    expect((await t.push.setPrivateMutes([["p", M1]])).ok).toBe(false);
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
    expect(t.push.state.privateMutes?.stale).toBe(true);
    expect((await t.push.setPrivateMutes([])).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toBeNull();
    expect(t.push.state.privateMutes?.stale).toBe(false);
  });

  it("an empty wanted list (only words): in line after enable, nothing to send", async () => {
    const { t, counts } = await setup({ enable: false });
    await t.push.setPrivateMutes([["word", "x"]], ACK);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.push.state.privateMutes).toEqual({
      on: true,
      held: false,
      stale: false,
      clearing: false,
    });
    expect(await t.push.repair()).toMatchObject({ ok: true });
    expect(patches(t)).toHaveLength(0);
    expect(counts.encrypt).toBe(0);
  });

  it("a repair re-create (201 after 404) sends the list again", async () => {
    const { t, gateway, counts } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    // Lost: the gateway deleted it (404) → repair re-creates (201) and sends the list.
    gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
    expect(t.push.state.privateMutes).toMatchObject({ on: true, held: true, stale: false });
    expect(counts.encrypt).toBe(2);
  });

  it("a new gateway key: stale, and the next call re-sends to it", async () => {
    const { t, gateway, counts } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    const sk = generateSecretKey();
    gateway.meta.pubkey = getPublicKey(sk);
    gateway.decryptPrivateMutes = (payload, sender) =>
      decrypt(payload, getConversationKey(sk, sender));
    for (const s of gateway.subs.values()) {
      delete s.privateMutes;
      s.settings.has_private_mutes = false;
    }
    await t.push.setGateway(gateway.origin);
    expect(t.push.state.privateMutes?.stale).toBe(true);
    expect((await t.push.setPrivateMutes([["p", M1]])).ok).toBe(true);
    expect(counts.encrypt).toBe(2);
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
  });

  it("feature off then on (same key): seen off → sent again on the next call", async () => {
    const { t, gateway } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    gateway.meta.preferences = { ...gateway.meta.preferences, private_mutes: false };
    await t.push.setGateway(gateway.origin);
    expect(t.push.state.gateway?.privateMutes).toBe(false);
    // Purged meanwhile at the gateway, which still says nothing to a client that does not read.
    for (const s of gateway.subs.values()) {
      delete s.privateMutes;
    }
    gateway.meta.preferences = { ...gateway.meta.preferences, private_mutes: true };
    await t.push.setGateway(gateway.origin);
    expect(t.push.state.privateMutes?.stale).toBe(true);
    const n = patches(t).length;
    expect((await t.push.setPrivateMutes([["p", M1]])).ok).toBe(true);
    expect(patches(t).length).toBe(n + 1);
    expect(gateway.privateMutes(subId(t))).toEqual([M1]);
  });

  it("disable drops the opt-in; enabling again needs ack", async () => {
    const { t } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    expect((await t.push.disable()).ok).toBe(true);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const body = t.gateway.bodies("POST", CREATE).at(-1) as { private_mutes?: string };
    expect(body.private_mutes).toBeUndefined();
    expect(t.push.state.privateMutes?.on).toBe(false);
    expect(await t.push.setPrivateMutes([["p", M1]])).toMatchObject({ detail: "notOptedIn" });
  });

  it("another gateway: the opt-in does not carry over", async () => {
    const { t } = await setup({ enable: false });
    await t.push.setPrivateMutes([["p", M1]], ACK);
    const other = gatewayWithMutes("https://other.example.com");
    t.gateway.elsewhere = other.fetch;
    expect((await t.push.setGateway(other.origin)).ok).toBe(true);
    expect(await t.push.setPrivateMutes([["p", M1]])).toMatchObject({ detail: "notOptedIn" });
    // Nor into a create there.
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const body = other.bodies("POST", CREATE).at(-1) as { private_mutes?: string };
    expect(body).toBeDefined();
    expect(body.private_mutes).toBeUndefined();
  });

  it("cross-tab: the state is shared, the list is not; a tab with an older list sends nothing", async () => {
    const { t, signer } = await setup();
    await t.push.setPrivateMutes([["p", M1]], ACK);
    const t2 = createTestPush({
      gateway: t.gateway,
      signer,
      store: t.store,
      pushManager: t.pushManager,
      notification: t.notification,
      locks: t.locks,
      channels: t.channels,
    });
    await t2.push.start();
    await t2.push.setAccount(signer.pubkey);
    expect(t2.push.state.privateMutes).toMatchObject({ on: true, held: true, stale: false });
    // Tab 2 chooses another list; tab 1 still holds M1 and must not send it back.
    expect((await t2.push.setPrivateMutes([["p", M2]])).ok).toBe(true);
    t.gateway.failNext({ status: 503 }, { method: "PATCH" });
    await t2.push.setPrivateMutes([["p", M3]]);
    await t.push.refresh();
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.gateway.privateMutes(subId(t))).toEqual([M2]);
    await t2.push.repair();
    expect(t.gateway.privateMutes(subId(t))).toEqual([M3]);
  });

  it("state.lists.encryptedMutes: a kind 10000 with private entries not applied", async () => {
    const { t, sk } = await setup();
    const list = finalizeEvent(
      { kind: 10000, created_at: 1764719000, tags: [["p", M1]], content: "ciphertext?iv=x" },
      sk,
    );
    await t.push.updateLists([list]);
    expect(t.push.state.lists?.encryptedMutes).toBe(true);
    await t.push.setPrivateMutes([["p", M2]], ACK);
    expect(t.push.state.lists?.encryptedMutes).toBe(false);
  });
});

describe("switchGateway with private mutes", () => {
  it("a gateway without them is a loss and gets no field; a throwing encrypt does not stop the switch", async () => {
    const from = createFakeGateway({ origin: "https://old.example.com" });
    const plainTo = createFakeGateway({ origin: "https://new.example.com" });
    const fetch: typeof globalThis.fetch = (input, init) =>
      String(input).startsWith(plainTo.origin)
        ? plainTo.fetch(input, init)
        : from.fetch(input, init);
    const store = new MemoryRecordStore();
    const subscription = {
      endpoint: "https://push.example.net/old",
      keys: { p256dh: "BAAA", auth: "AAAA" },
    };
    const { signer } = nip44Signer();
    await new NostrPushClient({ gateway: from.origin, store, signer, fetch }).create({
      subscription,
    });
    let shown: unknown[] = [];
    const result = await switchGateway({
      gateway: plainTo.origin,
      accounts: [{ signer, privateMutes: [["p", M1]] }],
      store,
      fetch,
      confirm: async (losses) => {
        shown = losses;
        return true;
      },
      obtainEndpoint: async () => ({
        subscription: { ...subscription, endpoint: "https://push.example.net/new" },
      }),
    });
    expect(result.status).toBe("switched");
    expect(shown).toEqual([{ pubkey: await signer.getPublicKey(), type: "privateMutes" }]);
    const body = plainTo.bodies("POST", CREATE).at(-1) as { private_mutes?: string };
    expect(body.private_mutes).toBeUndefined();

    // A signer whose encrypt throws synchronously: created without them.
    const to = gatewayWithMutes("https://third.example.com");
    const fetch2: typeof globalThis.fetch = (input, init) =>
      String(input).startsWith(to.origin) ? to.fetch(input, init) : fetch(input, init);
    signer.nip44.encrypt = () => {
      throw new Error("signer has no nip44");
    };
    const again = await switchGateway({
      gateway: to.origin,
      accounts: [{ signer, privateMutes: [["p", M1]] }],
      store,
      fetch: fetch2,
      confirm: async () => true,
      obtainEndpoint: async () => ({
        subscription: { ...subscription, endpoint: "https://push.example.net/third" },
      }),
    });
    expect(again.status).toBe("switched");
    expect(again.created[0]?.result.settings.has_private_mutes).toBe(false);
  });

  it("encrypts the list to the new gateway's pubkey; without nip44 it is a loss", async () => {
    const from = createFakeGateway({ origin: "https://old.example.com" });
    const to = gatewayWithMutes("https://new.example.com");
    const fetch: typeof globalThis.fetch = (input, init) =>
      String(input).startsWith(to.origin) ? to.fetch(input, init) : from.fetch(input, init);
    const store = new MemoryRecordStore();
    const subscription = {
      endpoint: "https://push.example.net/old",
      keys: { p256dh: "BAAA", auth: "AAAA" },
    };
    const withNip44 = nip44Signer();
    const plain = fakeSigner({ secretKey: generateSecretKey() });
    for (const signer of [withNip44.signer, plain]) {
      await new NostrPushClient({ gateway: from.origin, store, signer, fetch }).create({
        subscription,
        preferences: { categories: ["reply"] },
      });
    }
    let shown: unknown[] = [];
    const tags = [
      ["p", M1],
      ["e", "x"],
      ["p", "nothex"],
    ];
    const result = await switchGateway({
      gateway: to.origin,
      accounts: [withNip44.signer, plain].map((signer) => ({ signer, privateMutes: tags })),
      store,
      fetch,
      confirm: async (losses) => {
        shown = losses;
        return true;
      },
      obtainEndpoint: async () => ({
        subscription: { ...subscription, endpoint: "https://push.example.net/new" },
      }),
    });
    expect(result.status).toBe("switched");
    expect(shown).toEqual([{ pubkey: await plain.getPublicKey(), type: "privateMutes" }]);
    const byOwner = new Map(result.created.map((c) => [c.pubkey, c.result.settings] as const));
    const mine = byOwner.get(await withNip44.signer.getPublicKey());
    const theirs = byOwner.get(await plain.getPublicKey());
    expect(mine?.has_private_mutes).toBe(true);
    expect(to.privateMutes(mine?.id as string)).toEqual([M1]);
    expect(theirs?.has_private_mutes).toBe(false);
    expect(to.privateMutes(theirs?.id as string)).toBeNull();
    expect(withNip44.counts.encrypt).toBe(1);
  });
});

describe("FakeGateway private mutes", () => {
  it("checks a payload when a create inserts, not on a re-create; null clears", async () => {
    const gateway = gatewayWithMutes();
    const { signer } = nip44Signer();
    const store = new MemoryRecordStore();
    const client = new NostrPushClient({
      gateway: gateway.origin,
      store,
      signer,
      fetch: gateway.fetch,
    });
    const subscription = {
      endpoint: "https://push.example.net/a",
      keys: { p256dh: "BAAA", auth: "AAAA" },
    };
    const payload = await signer.nip44.encrypt(gateway.meta.pubkey, JSON.stringify([["p", M1]]));
    await expect(
      client.create({ subscription, privateMutes: "!!!", preferences: { categories: ["reply"] } }),
    ).rejects.toMatchObject({ status: 400 });
    const first = await client.create({ subscription, privateMutes: payload });
    expect(first.settings.has_private_mutes).toBe(true);
    expect(gateway.privateMutes(first.settings.id)).toEqual([M1]);
    const again = await client.create({ subscription, privateMutes: "!!!" });
    expect(again.settings.id).toBe(first.settings.id);
    expect(gateway.privateMutes(first.settings.id)).toEqual([M1]);
    // Repeated p tags count toward max_mute_entries, as at the gateway.
    gateway.meta.limits = { ...gateway.meta.limits, max_mute_entries: 2 };
    const twice = await signer.nip44.encrypt(
      gateway.meta.pubkey,
      JSON.stringify([
        ["p", M1],
        ["p", M1],
        ["p", M1],
      ]),
    );
    await expect(
      client.modify(first.settings.id, () => ({ private_mutes: twice })),
    ).rejects.toMatchObject({ status: 400, code: "too_many" });
    const cleared = await client.modify(first.settings.id, () => ({ private_mutes: null }));
    expect(cleared.has_private_mutes).toBe(false);
    expect(gateway.privateMutes(first.settings.id)).toBeNull();
  });
});
