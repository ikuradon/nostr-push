/** `MODE=personal`: what it sets, and what stops the start (GUIDE §1.15). */
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { operatorPage } from "../src/http/page.ts";
import { waitFor } from "./support/harness.ts";
import { mention, on, outsideWorld, type Person } from "./support/outside.ts";

const vapid = await generateVapidKeys();
const owner = getPublicKey(TEST_SECRET_KEYS.alice);
const env = {
  MODE: "personal",
  OWNER: nip19.npubEncode(owner),
  GATEWAY_ORIGIN: "https://push.example.com",
  GATEWAY_SECRET_KEY: "11".repeat(32),
  OPERATOR_CONTACT: "mailto:admin@example.com",
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
  VAPID_SUBJECT: "mailto:admin@example.com",
  LOG_SALT: "a salt for this test only",
};
const load = (over: Record<string, string> = {}) => loadConfig({ ...env, ...over });

describe("MODE=personal", () => {
  it("needs nothing but the owner, the keys and a contact", () => {
    const c = load({ DB_PATH: ":memory:" });
    expect(c).toMatchObject({
      owner,
      access: "closed",
      approvedPubkeys: new Set([owner]),
      watchExternal: true,
      externalDm: true,
      acceptNip9a: true,
      dm: true,
      limits: { max_extra_relays: 10, max_subscriptions_per_pubkey: 10 },
      capacity: { maxSubscriptions: 10 },
    });
    const gateway = new Gateway(c);
    try {
      expect(gateway.metadata()).toMatchObject({ access: "closed", features: ["user_auth"] });
      expect(gateway.metadata().preferences.categories).toContain("dm");
      // The only lightning address is the owner's own.
      expect(gateway.metadata().preferences.opt_in_categories).toEqual(["zap", "quote", "post"]);
      // The owner's key is nobody's business.
      expect(JSON.stringify(gateway.metadata())).not.toContain(owner);
    } finally {
      gateway.store.close();
    }
    expect(operatorPage(c)).toContain("It never signs in as anybody else");
    expect(operatorPage(c)).toContain("new posts of a few people whom they chose");
    expect(operatorPage(c)).not.toMatch(new RegExp(`${owner}|${env.OWNER}`));
  });

  it("does not start with settings that say otherwise, and names all of them", () => {
    const others = { ACCESS: "open", WATCH_EXTERNAL: "0", EXTERNAL_DM: "0", ACCEPT_NIP9A: "0" };
    expect(() => load(others)).toThrow(
      "contradicts ACCESS=open, WATCH_EXTERNAL=0, EXTERNAL_DM=0, ACCEPT_NIP9A=0",
    );
    expect(() => load({ APPROVED_PUBKEYS: "22".repeat(32) })).toThrow("APPROVED_PUBKEYS");
    expect(() => load({ DM_NOTIFICATIONS: "0" })).toThrow("MODE=personal contradicts");
    expect(() => load({ OPERATOR_CONTACT: "" })).toThrow("MODE=personal needs OPERATOR_CONTACT");
    expect(() => load({ ACCESS: "closed", WATCH_EXTERNAL: "1" })).not.toThrow();
    // That one is theirs to choose.
    expect(load({ ZAPS: "0" }).zaps).toBe(false);
  });

  it("takes the address from a variable of the platform it runs at", () => {
    const at = (GATEWAY_ORIGIN: string, over: Record<string, string> = {}) =>
      load({ GATEWAY_ORIGIN, ...over }).origin;
    expect(at("$RENDER_EXTERNAL_URL", { RENDER_EXTERNAL_URL: "https://mine.example.com" })).toBe(
      "https://mine.example.com",
    );
    expect(at("https://$APP.example.com", { APP: "mine" })).toBe("https://mine.example.com");
    expect(() => at("https://$APP.example.com")).toThrow("APP is required");
  });

  it("an owner without the mode, or a mode nobody knows, is a mistake and not ignored", () => {
    expect(() => load({ MODE: "" })).toThrow("OWNER needs MODE=personal");
    expect(() => load({ MODE: "general" })).toThrow("MODE takes personal");
    expect(() => load({ OWNER: "" })).toThrow("OWNER is required");
    expect(() =>
      load({ OWNER: nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(17))) }),
    ).toThrow("OWNER is the gateway itself");
  });

  it("a secret key in OWNER stops the start, and is not repeated", () => {
    const secret = generateSecretKey();
    for (const wrong of [nip19.nsecEncode(secret), Buffer.from(secret).toString("hex")]) {
      let message = "";
      try {
        load({ OWNER: wrong });
      } catch (e) {
        message = String(e);
      }
      expect(message).toContain("never a secret key");
      expect(message).not.toContain(wrong.slice(4, 20));
    }
  });
});

describe("a gateway for one person", () => {
  const world = outsideWorld();

  it("takes nobody else, and reads a relay its owner named by hand", async () => {
    const { h } = world;
    const r = await world.relay();
    await h.start(on({ owner }));
    const device = await h.push.device("phone");
    const relays = { extra: [r.url.replace("ws:", "WS:"), r.url] };
    const s = await h.subscribe(TEST_SECRET_KEYS.alice, device, {
      preferences: { categories: ["mention"], public_mute_list: false },
      relays,
    });
    expect(s.unsupported).toEqual([]);
    const me: Person = { ...s, sk: TEST_SECRET_KEYS.alice, pk: owner, device: "phone" };
    await world.covered(me, r);
    expect(await world.diagnostics(me)).toMatchObject({
      readiness: { public: "ok" },
      relays: [{ url: r.url, sources: ["extra"] }],
    });
    const post = mention(me);
    r.publish(post);
    await waitFor(() => world.told(me).includes(post.id));
    await expect(h.subscribe(TEST_SECRET_KEYS.bob, device)).rejects.toThrow("403");
  });
});
