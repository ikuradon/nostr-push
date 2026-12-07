import { describe, expect, it } from "vitest";
import { RFC8291_VECTOR as V } from "../src/fixtures/index.ts";
import { base64urlDecode, base64urlEncode, utf8Decode, utf8Encode } from "../src/index.ts";
import {
  decryptAes128gcm,
  encryptAes128gcm,
  generateP256KeyPair,
  generateVapidKeys,
  importP256Private,
  paddedLength,
  vapidAuthorization,
  verifyVapidAuthorization,
} from "../src/webpush/index.ts";

const d = base64urlDecode;

describe("RFC 8291 aes128gcm", () => {
  it("reproduces the RFC 8291 Appendix A body", async () => {
    const body = await encryptAes128gcm(utf8Encode(V.plaintext), d(V.uaPublic), d(V.authSecret), {
      salt: d(V.salt),
      asKeyPair: { publicKey: d(V.asPublic), privateKey: d(V.asPrivate) },
      recordSize: V.recordSize,
    });
    expect(base64urlEncode(body)).toBe(V.body);
  });

  it("decrypts the RFC body", async () => {
    const pt = await decryptAes128gcm(
      d(V.body),
      { publicKey: d(V.uaPublic), privateKey: d(V.uaPrivate) },
      d(V.authSecret),
    );
    expect(utf8Decode(pt)).toBe(V.plaintext);
  });

  it("round-trips with padding", async () => {
    const ua = await generateP256KeyPair();
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const msg = utf8Encode(JSON.stringify({ v: 1, to: "x", sub: "y", wake: true }));
    const padded = paddedLength(msg.length, 2400);
    expect(padded).toBe(256);
    const body = await encryptAes128gcm(msg, ua.publicKey, auth, { paddedLength: padded ?? 0 });
    expect(body.length).toBe(256 + 103 - 1);
    expect(await decryptAes128gcm(body, ua, auth)).toEqual(msg);
  });

  it("requires rs to exceed the record (RFC 8291 §4)", async () => {
    const ua = await generateP256KeyPair();
    const auth = new Uint8Array(16);
    // padded + 16 == rs is refused; one byte less is fine.
    await expect(
      encryptAes128gcm(new Uint8Array(10), ua.publicKey, auth, { paddedLength: 4080 }),
    ).rejects.toThrow("record");
    await expect(
      encryptAes128gcm(new Uint8Array(10), ua.publicKey, auth, { paddedLength: 4079 }),
    ).resolves.toHaveLength(4079 + 16 + 86);
  });

  it("computes padded lengths within budget", () => {
    expect(paddedLength(2399, 2400)).toBe(2400);
    expect(paddedLength(2400, 2400)).toBeUndefined();
    expect(paddedLength(2000, 2400)).toBe(2048);
    expect(paddedLength(2200, 2400)).toBe(2304);
  });
});

describe("VAPID", () => {
  it("signs and verifies", async () => {
    const keys = await generateVapidKeys();
    const endpoint = "https://push.example.net/send/abc";
    const header = await vapidAuthorization(endpoint, keys, "mailto:admin@example.com", {
      now: 1000,
    });
    const ok = await verifyVapidAuthorization(header, {
      audience: "https://push.example.net",
      expectedKey: keys.publicKey,
      now: 1001,
    });
    expect(ok.ok).toBe(true);

    const other = await generateVapidKeys();
    expect(
      await verifyVapidAuthorization(header, {
        audience: "https://push.example.net",
        expectedKey: other.publicKey,
        now: 1001,
      }),
    ).toEqual({ ok: false, reason: "key" });
    expect(
      await verifyVapidAuthorization(header, { audience: "https://other.example", now: 1001 }),
    ).toEqual({ ok: false, reason: "audience" });
    expect(
      await verifyVapidAuthorization(header, { audience: "https://push.example.net", now: 999999 }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      await verifyVapidAuthorization(header.replace(/k=.*/, `k=${other.publicKey}`), {
        audience: "https://push.example.net",
        now: 1001,
      }),
    ).toEqual({ ok: false, reason: "signature" });
    expect(await verifyVapidAuthorization(undefined, { audience: "x" })).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  const signClaims = async (
    keys: { publicKey: string; privateKey: string },
    claims: unknown,
  ): Promise<string> => {
    const enc = (o: unknown) => base64urlEncode(utf8Encode(JSON.stringify(o)));
    const input = `${enc({ typ: "JWT", alg: "ES256" })}.${enc(claims)}`;
    const key = await importP256Private(d(keys.privateKey), d(keys.publicKey), "ECDSA");
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        new TextEncoder().encode(input),
      ),
    );
    return `vapid t=${input}.${base64urlEncode(sig)}, k=${keys.publicKey}`;
  };

  it("validates claims: aud arrays, nbf, non-object payloads, bad expected keys", async () => {
    const keys = await generateVapidKeys();
    const aud = "https://bridge.example.org";
    const opts = { audience: aud, now: 1000 };
    const base = { exp: 2000, sub: "mailto:a@example.com" };
    expect(
      (await verifyVapidAuthorization(await signClaims(keys, { ...base, aud: [aud, "x"] }), opts))
        .ok,
    ).toBe(true);
    expect(
      await verifyVapidAuthorization(await signClaims(keys, { ...base, aud: ["x"] }), opts),
    ).toEqual({ ok: false, reason: "audience" });
    expect(
      await verifyVapidAuthorization(await signClaims(keys, { ...base, aud, nbf: 1500 }), opts),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      (await verifyVapidAuthorization(await signClaims(keys, { ...base, aud, nbf: 900 }), opts)).ok,
    ).toBe(true);
    for (const claims of [null, 5, "x", [aud]]) {
      expect(await verifyVapidAuthorization(await signClaims(keys, claims), opts)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
    const good = await signClaims(keys, { ...base, aud });
    expect(await verifyVapidAuthorization(good, { ...opts, expectedKey: "!!!" })).toEqual({
      ok: false,
      reason: "key",
    });
  });
});
