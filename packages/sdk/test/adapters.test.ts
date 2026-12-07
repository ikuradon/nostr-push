import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { bytesToHex, finalizeEvent, type Nip07Signer } from "@nostr-push/protocol";
import { sampleContactList, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { seckeySigner } from "rx-nostr-crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ndkSigner } from "../src/adapters/ndk.ts";
import { nostrToolsSigner } from "../src/adapters/nostr-tools.ts";
import { rxNostrSigner } from "../src/adapters/rx-nostr.ts";
import { MemoryRecordStore, NostrPushClient, windowNostrSigner } from "../src/index.ts";
import { MockGateway } from "./mock-gateway.ts";

const sk = TEST_SECRET_KEYS.alice;
const skHex = bytesToHex(sk);

const custom: Nip07Signer = {
  getPublicKey: async () => TEST_PUBKEYS.alice,
  signEvent: async (t) => finalizeEvent(t, sk),
};

const adapters: [string, () => Nip07Signer, boolean][] = [
  ["custom signer", () => custom, false],
  [
    "window.nostr (default)",
    () => {
      (globalThis as unknown as { window: unknown }).window = { nostr: nostrToolsSigner(sk) };
      return windowNostrSigner();
    },
    true,
  ],
  ["nostr-tools", () => nostrToolsSigner(sk), true],
  ["NDK", () => ndkSigner(new NDKPrivateKeySigner(skHex)), true],
  ["rx-nostr", () => rxNostrSigner(seckeySigner(skHex)), false],
];

describe("ndkSigner nip44 never uses NIP-04 (gate F3)", () => {
  const nip04Payload = "dGVzdA==?iv=AAAAAAAAAAAAAAAAAAAAAA==";
  // As NDK 2.10.0 (and NDKNip46Signer up to 2.11.0): the scheme argument does not exist.
  const stand = (encrypted: string) => {
    const calls: string[] = [];
    const ndk = {
      encrypt: async () => {
        calls.push("encrypt");
        return encrypted;
      },
      decrypt: async () => {
        calls.push("decrypt");
        return "plain";
      },
    };
    return { signer: ndkSigner(ndk as never), calls };
  };

  it("encrypt rejects when the NDK signer answered with a NIP-04 payload", async () => {
    const { signer } = stand(nip04Payload);
    await expect(signer.nip44?.encrypt(TEST_PUBKEYS.gateway, "secret")).rejects.toThrow("NIP-04");
  });

  it("a NIP-44 payload passes", async () => {
    const { signer } = stand("AgAAbase64");
    expect(await signer.nip44?.encrypt(TEST_PUBKEYS.gateway, "secret")).toBe("AgAAbase64");
  });

  it("decrypt does not hand a NIP-04 payload to the signer", async () => {
    const { signer, calls } = stand("");
    await expect(signer.nip44?.decrypt?.(TEST_PUBKEYS.gateway, nip04Payload)).rejects.toThrow(
      "NIP-44",
    );
    expect(calls).toEqual([]);
  });
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

/** The shared create fixture, run through every adapter. */
describe.each(adapters)("create fixture via %s", (_name, make, hasNip44) => {
  it("registers, lists and stores the routing record", async () => {
    const gw = new MockGateway();
    const store = new MemoryRecordStore();
    const client = new NostrPushClient({
      gateway: "https://push.example.com/some/path",
      store,
      signer: make(),
      fetch: gw.fetch,
      now: () => gw.now,
    });
    const r = await client.create({
      subscription: {
        endpoint: "https://web.push.apple.com/send/fixture",
        keys: { p256dh: gw.meta.vapid_public_key, auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      },
      label: "Phone",
      preferences: { categories: ["reply", "mention", "dm"] },
      lists: [sampleContactList()],
    });
    expect(r.created).toBe(true);
    expect(r.settings.preferences.categories).toEqual(["reply", "mention", "dm"]);
    const create = gw.seen.find((s) => s.method === "POST" && s.path === "/v1/subscriptions");
    expect(create).toMatchObject({ auth: "nip98", pubkey: TEST_PUBKEYS.alice });
    expect((create?.body as { create_id?: string } | undefined)?.create_id).toMatch(
      /^[A-Za-z0-9_-]{22,}$/,
    );
    const rec = await client.record(r.settings.id);
    expect(rec).toMatchObject({
      gateway: "https://push.example.com/v1",
      to: TEST_PUBKEYS.alice,
      retired: false,
    });
    expect(await client.list()).toHaveLength(1);

    const signer = make();
    if (hasNip44) {
      const ct = await signer.nip44?.encrypt(TEST_PUBKEYS.gateway, '[["p","x"]]');
      expect(
        decrypt(ct ?? "", getConversationKey(TEST_SECRET_KEYS.gateway, TEST_PUBKEYS.alice)),
      ).toBe('[["p","x"]]');
    } else {
      expect(signer.nip44).toBeUndefined();
    }
  });
});
