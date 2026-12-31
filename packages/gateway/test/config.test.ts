/** Issue #12: VAPID key normalisation and the example push origins. */
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { matchPushOrigin, type PushOrigin } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { describe, expect, it } from "vitest";
import { loadConfig, makeConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { optInCategories } from "../src/opt-in.ts";

const vapid = await generateVapidKeys();
const base = {
  origin: "https://push.example.com",
  secretKey: TEST_SECRET_KEYS.gateway,
  attachedRelays: ["wss://relay.example.com"],
};
const pad = (s: string) => s + "=".repeat((4 - (s.length % 4)) % 4);

describe("bridges nobody listed", () => {
  const make = (over: Partial<Parameters<typeof makeConfig>[0]>) => () =>
    makeConfig({ ...base, vapid: { ...vapid, subject: "mailto:admin@example.com" }, ...over });

  it("ACCEPT_BRIDGES needs a list to go beyond", () => {
    expect(make({ acceptBridges: true })).toThrow("needs PUSH_ORIGINS");
    expect(make({ acceptBridges: true, pushOrigins: [] })).not.toThrow();
  });

  it("ZAPS has to be turned on where strangers name the servers", () => {
    expect(make({})().zaps).toBe(false);
    expect(make({ zaps: true })().zaps).toBe(true);
  });

  it("POSTS has to be turned on too, and is offered only where a relay is read", () => {
    const offered = (over: Parameters<typeof make>[0]) => optInCategories(make(over)());
    expect(make({})()).toMatchObject({ posts: false, maxAuthorsTotal: 10_000 });
    expect(offered({ posts: true })).toEqual(["quote", "post"]);
    expect(offered({ posts: true, attachedRelays: [], acceptNip9a: true })).toEqual(["quote"]);
    expect(make({ maxAuthorsTotal: -1 })).toThrow("MAX_AUTHORS_TOTAL");
  });

  it("REFUSED_HOSTS takes names, not addresses of the web", () => {
    expect(make({ refusedHosts: ["Bridge.Example.net."] })().refusedHosts).toEqual([
      "bridge.example.net",
    ]);
    for (const wrong of ["https://a.example", "a.example:8443", "a.example/x", "*.a.example"]) {
      expect(make({ refusedHosts: [wrong] }), wrong).toThrow("REFUSED_HOSTS takes host names");
    }
  });
});

describe("VAPID keys", () => {
  it("accepts padded keys and stores and publishes them unpadded", () => {
    expect(pad(vapid.publicKey)).not.toBe(vapid.publicKey);
    const config = makeConfig({
      ...base,
      vapid: {
        publicKey: pad(vapid.publicKey),
        privateKey: pad(vapid.privateKey),
        subject: "mailto:admin@example.com",
      },
    });
    expect(config.vapid.publicKey).toBe(vapid.publicKey);
    expect(config.vapid.privateKey).toBe(vapid.privateKey);
    const gateway = new Gateway(config);
    try {
      expect(gateway.metadata().vapid_public_key).toBe(vapid.publicKey);
    } finally {
      gateway.store.close();
    }
  });

  it("rejects standard base64 with a clear message", () => {
    // Standard base64 (`+` and `/`) is not the wire alphabet.
    const standard = `+/${vapid.publicKey.slice(2)}`;
    expect(() =>
      makeConfig({
        ...base,
        vapid: { ...vapid, publicKey: standard, subject: "mailto:admin@example.com" },
      }),
    ).toThrow(/VAPID public key must be base64url/);
  });
});

describe(".env.example", () => {
  it("PUSH_ORIGINS parses and accepts Chromium endpoints", () => {
    const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    const line = text.split("\n").find((l) => l.startsWith("PUSH_ORIGINS="));
    const origins = JSON.parse(line?.slice("PUSH_ORIGINS=".length) ?? "") as PushOrigin[];
    expect(matchPushOrigin("https://jmt17.google.com/fcm/send/x", origins)).toBeDefined();
    expect(matchPushOrigin("https://fcm.googleapis.com/fcm/send/x", origins)).toBeDefined();
  });
});

describe("examples/general", () => {
  it("the settings start a gateway that watches public relays once the keys are filled in", () => {
    const url = new URL("../examples/general/gateway.env.example", import.meta.url);
    const env = parseEnv(readFileSync(url, "utf8"));
    const c = loadConfig({
      ...env,
      GATEWAY_SECRET_KEY: "11".repeat(32),
      LOG_SALT: "a salt for this test only",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
    });
    expect(c).toMatchObject({ attachedRelays: [], watchExternal: true, trustProxy: true });
    expect(c.capacity.maxSubscriptions).toBe(2000);
  });
});
