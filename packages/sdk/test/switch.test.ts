import { finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { SELECTED_KEY } from "@nostr-push/sw/store";
import { describe, expect, it } from "vitest";
import { MemoryRecordStore, NostrPushClient, switchGateway } from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const signerFor = (sk: Uint8Array, pk: string): Nip07Signer => ({
  getPublicKey: async () => pk,
  signEvent: async (t) => finalizeEvent(t, sk),
});
const alice = signerFor(TEST_SECRET_KEYS.alice, TEST_PUBKEYS.alice);
const bob = signerFor(TEST_SECRET_KEYS.bob, TEST_PUBKEYS.bob);

const setup = async () => {
  const oldGw = new MockGateway("https://old.example.com");
  const newGw = new MockGateway("https://new.example.com", {
    preferences: {
      categories: ["reply", "mention"],
      from: ["all"],
      mutes: [],
      private_mutes: false,
    },
  });
  const fetchFn: typeof fetch = (input, init) =>
    String(input).startsWith(oldGw.origin) ? oldGw.fetch(input, init) : newGw.fetch(input, init);
  const store = new MemoryRecordStore();
  const sub = {
    endpoint: "https://web.push.apple.com/send/old",
    keys: { p256dh: "BAAA", auth: "AAAA" },
  };
  for (const s of [alice, bob]) {
    await new NostrPushClient({ gateway: oldGw.origin, store, signer: s, fetch: fetchFn }).create({
      subscription: sub,
      preferences: { categories: ["dm", "reply"], mutes: { pubkeys: [] } },
    });
  }
  return { oldGw, newGw, fetchFn, store };
};

describe("switchGateway", () => {
  it("shows losses, moves every account and deletes at the old gateway", async () => {
    const { oldGw, newGw, fetchFn, store } = await setup();
    let shown: unknown[] = [];
    let obtainedWith: string | undefined;
    const accounts = [alice, bob].map((signer) => ({
      signer,
      preferences: { categories: ["dm" as const, "reply" as const], mutes: { pubkeys: [] } },
    }));
    const result = await switchGateway({
      gateway: "new.example.com",
      accounts,
      store,
      fetch: fetchFn,
      confirm: async (losses) => {
        shown = losses;
        expect(obtainedWith).toBeUndefined();
        return true;
      },
      obtainEndpoint: async (key) => {
        obtainedWith = key;
        return {
          subscription: {
            endpoint: "https://web.push.apple.com/send/new",
            keys: { p256dh: "BAAA", auth: "AAAA" },
          },
        };
      },
    });
    expect(result.status).toBe("switched");
    expect(shown).toContainEqual({ pubkey: TEST_PUBKEYS.alice, type: "category", value: "dm" });
    expect(shown).toContainEqual({ pubkey: TEST_PUBKEYS.bob, type: "mute", value: "pubkeys" });
    expect(obtainedWith).toBe(newGw.meta.vapid_public_key);
    expect(result.created).toHaveLength(2);
    expect(result.created[0]?.result.settings.preferences.categories).toEqual(["reply"]);
    expect(newGw.subs.size).toBe(2);
    expect(oldGw.subs.size).toBe(0);
    expect(result.pendingDeletes).toBe(0);
    const records = await store.listRecords();
    expect(records.every((r) => r.gateway === "https://new.example.com/v1")).toBe(true);
    expect(await store.getValue(SELECTED_KEY)).toMatchObject({ origin: "https://new.example.com" });
  });

  it("a category asked for by name moves along where it is offered, and is a loss elsewhere", async () => {
    for (const offered of [["zap"], undefined]) {
      const { newGw, fetchFn, store } = await setup();
      newGw.meta.preferences = {
        ...newGw.meta.preferences,
        from: ["all", "follows"],
        ...(offered ? { opt_in_categories: offered } : {}),
      };
      const result = await switchGateway({
        gateway: newGw.origin,
        accounts: [
          {
            signer: alice,
            preferences: {
              categories: ["reply", "zap"],
              from: { reply: "follows", zap: "follows" },
            },
          },
        ],
        store,
        fetch: fetchFn,
        confirm: async () => true,
        obtainEndpoint: async () => ({
          subscription: {
            endpoint: "https://web.push.apple.com/send/new",
            keys: { p256dh: "BAAA", auth: "AAAA" },
          },
        }),
      });
      expect(result.losses).toEqual(
        offered ? [] : [{ pubkey: TEST_PUBKEYS.alice, type: "category", value: "zap" }],
      );
      // Refused here, the account would be at neither gateway: the endpoint is given up by then.
      expect(result.failed).toEqual([]);
      const { categories, from } = result.created[0]?.result.settings.preferences ?? {};
      expect({ categories, from }).toEqual(
        offered
          ? { categories: ["reply", "zap"], from: { reply: "follows", zap: "follows" } }
          : { categories: ["reply"], from: { reply: "follows" } },
      );
    }
  });

  it("does nothing when the user declines", async () => {
    const { oldGw, fetchFn, store } = await setup();
    let obtained = false;
    const result = await switchGateway({
      gateway: "https://new.example.com",
      accounts: [{ signer: alice }],
      store,
      fetch: fetchFn,
      confirm: async () => false,
      obtainEndpoint: async () => {
        obtained = true;
        throw new Error("unreachable");
      },
    });
    expect(result.status).toBe("cancelled");
    expect(obtained).toBe(false);
    expect(oldGw.subs.size).toBe(2);
  });

  it("reports accounts the new gateway refuses", async () => {
    const { newGw, fetchFn, store } = await setup();
    newGw.denied.add(TEST_PUBKEYS.bob);
    const result = await switchGateway({
      gateway: "https://new.example.com",
      accounts: [{ signer: alice }, { signer: bob }],
      store,
      fetch: fetchFn,
      confirm: async () => true,
      obtainEndpoint: async () => ({
        subscription: {
          endpoint: "https://web.push.apple.com/send/n",
          keys: { p256dh: "BAAA", auth: "AAAA" },
        },
      }),
    });
    expect(result.losses).toContainEqual({
      pubkey: TEST_PUBKEYS.bob,
      type: "access",
      status: 403,
      code: "closed",
    });
    expect(result.failed.map((f) => f.pubkey)).toEqual([TEST_PUBKEYS.bob]);
    expect(result.created.map((c) => c.pubkey)).toEqual([TEST_PUBKEYS.alice]);
  });

  it("does not release the endpoint when aborted during confirm", async () => {
    const { oldGw, fetchFn, store } = await setup();
    const ctl = new AbortController();
    let obtained = false;
    await expect(
      switchGateway({
        gateway: "https://new.example.com",
        accounts: [{ signer: alice }],
        store,
        fetch: fetchFn,
        signal: ctl.signal,
        confirm: async () => {
          ctl.abort(new Error("left the page"));
          return true;
        },
        obtainEndpoint: async () => {
          obtained = true;
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow("left the page");
    expect(obtained).toBe(false);
    expect(oldGw.subs.size).toBe(2);
    expect((await store.listRecords()).every((r) => !r.retired)).toBe(true);
  });
});
