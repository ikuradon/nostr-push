import {
  type BridgeProof,
  blindedRecipient,
  getPublicKey,
  utf8Decode,
  verifyBridgeProof,
} from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm, generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPLE,
  type Ctx,
  call,
  DEVICE_TOKEN,
  issue,
  KEY,
  lastChallenge,
  NOW,
  newDevice,
  push,
  setup,
  verify,
  wpOf,
} from "./support/bridge.ts";

let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

describe("key document and issuance", () => {
  it("publishes current and previous signing keys with CORS", async () => {
    const r = await call(ctx, "GET", "/.well-known/nostr-push-bridge.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.body).toEqual({
      pubkeys: [getPublicKey(TEST_SECRET_KEYS.bridge), getPublicKey(TEST_SECRET_KEYS.carol)],
    });
  });

  it("needs no password, but asks for one that is set", async () => {
    const body = { device_token: DEVICE_TOKEN, vapid_public_key: ctx.vapid.publicKey };
    expect((await call(ctx, "POST", "/v1/handles", body)).status).toBe(201);
    await ctx.close();
    ctx = await setup({ appAuthToken: "in every copy of the app" });
    const as = (token: string) =>
      call(ctx, "POST", "/v1/handles", body, { authorization: `Bearer ${token}` });
    expect((await call(ctx, "POST", "/v1/handles", body)).status).toBe(401);
    expect((await as("wrong")).status).toBe(401);
    expect((await as("in every copy of the app")).status).toBe(201);
  });

  it("validates issuance input", async () => {
    const base = { device_token: DEVICE_TOKEN, vapid_public_key: ctx.vapid.publicKey };
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, device_token: "xyz" }, "device_token"],
      [{ ...base, vapid_public_key: "AAAA" }, "vapid_public_key"],
      [{ ...base, environment: "staging" }, "environment"],
    ];
    for (const [b, code] of cases) {
      const r = await call(ctx, "POST", "/v1/handles", b);
      expect(r).toMatchObject({ status: 400, body: { error: code } });
    }
  });

  it("refuses a handle for an environment it has no key for, and says so", async () => {
    await ctx.close();
    ctx = await setup({ apns: { ...APPLE, keys: { sandbox: KEY } } });
    const body = { device_token: DEVICE_TOKEN, vapid_public_key: ctx.vapid.publicKey };
    expect(await call(ctx, "POST", "/v1/handles", body)).toMatchObject({
      status: 400,
      body: {
        error: "environment_unavailable",
        message: "this bridge has no APNs key for the production environment",
      },
    });
    expect(ctx.apns.sent).toHaveLength(0);
    await issue(ctx, { environment: "sandbox" });
  });

  it("issues an endpoint and a bridge_proof the gateway accepts", async () => {
    const device = await newDevice();
    const h = await issue(ctx, { recipient: TEST_PUBKEYS.recipient, p256dh: device.p256dh });
    expect(h.endpoint).toBe(`https://bridge.example.org/v1/apns/production/${h.handle}`);
    expect(h.bridge_proof?.expires_at).toBe(NOW + 600);
    const doc = (await call(ctx, "GET", "/.well-known/nostr-push-bridge.json")).body as {
      pubkeys: string[];
    };
    const req = {
      endpoint: h.endpoint,
      vapidPublicKey: ctx.vapid.publicKey,
      recipient: TEST_PUBKEYS.recipient,
      p256dh: device.p256dh,
    };
    const proof = h.bridge_proof as NonNullable<typeof h.bridge_proof>;
    expect(verifyBridgeProof(proof, req, { listedPubkeys: doc.pubkeys, now: NOW })).toEqual({
      ok: true,
    });
    // Bound to the VAPID key, recipient and p256dh it was issued for.
    const other = await generateVapidKeys();
    expect(
      verifyBridgeProof(proof, { ...req, vapidPublicKey: other.publicKey }, { now: NOW }).ok,
    ).toBe(false);
    expect(verifyBridgeProof(proof, { ...req, recipient: TEST_PUBKEYS.bob }, { now: NOW }).ok).toBe(
      false,
    );
    expect(verifyBridgeProof(proof, req, { now: NOW + 600 }).ok).toBe(false);
  });

  it("signs over a hash in place of the person, and takes one or the other", async () => {
    const device = await newDevice();
    const blind = "5a".repeat(32);
    const h = await issue(ctx, {
      recipient_hash: blindedRecipient(blind, TEST_PUBKEYS.recipient),
      p256dh: device.p256dh,
    });
    const req = {
      endpoint: h.endpoint,
      vapidPublicKey: ctx.vapid.publicKey,
      recipient: TEST_PUBKEYS.recipient,
      p256dh: device.p256dh,
    };
    const proof = h.bridge_proof as BridgeProof;
    expect(Object.keys(proof).sort()).toEqual(["expires_at", "pubkey", "sig"]);
    expect(verifyBridgeProof({ ...proof, blind }, req, { now: NOW }).ok).toBe(true);
    expect(verifyBridgeProof(proof, req, { now: NOW }).ok).toBe(false);

    const { p256dh } = device;
    const hash = "ab".repeat(32);
    for (const body of [
      { recipient: TEST_PUBKEYS.recipient, recipient_hash: hash, p256dh },
      { recipient_hash: hash.toUpperCase(), p256dh },
      { recipient_hash: hash },
    ]) {
      const r = await call(ctx, "POST", `/v1/handles/${h.handle}/proof`, body, {
        authorization: `Bearer ${h.handle_secret}`,
      });
      expect(r).toMatchObject({ status: 400, body: { error: "proof_input" } });
    }
  });

  it("re-issues proofs for another account with the handle secret only", async () => {
    const h = await issue(ctx);
    expect(h.bridge_proof).toBeUndefined();
    const device = await newDevice();
    const body = { recipient: TEST_PUBKEYS.bob, p256dh: device.p256dh };
    expect((await call(ctx, "POST", `/v1/handles/${h.handle}/proof`, body)).status).toBe(401);
    const r = await call(ctx, "POST", `/v1/handles/${h.handle}/proof`, body, {
      authorization: `Bearer ${h.handle_secret}`,
    });
    expect(r.status).toBe(200);
    const { bridge_proof } = r.body as { bridge_proof: Parameters<typeof verifyBridgeProof>[0] };
    expect(
      verifyBridgeProof(
        bridge_proof,
        {
          endpoint: h.endpoint,
          vapidPublicKey: ctx.vapid.publicKey,
          recipient: TEST_PUBKEYS.bob,
          p256dh: device.p256dh,
        },
        { now: NOW },
      ).ok,
    ).toBe(true);
  });
});

describe("delivery", () => {
  it("forwards the still-encrypted body and the device can decrypt it", async () => {
    const h = await issue(ctx);
    const device = await newDevice();
    const plaintext = '{"v":1,"type":"event","preview":"hello"}';
    const r = await push(ctx, h.endpoint, { device, plaintext, urgency: "high", ttl: "120" });
    expect(r.status).toBe(201);
    expect(r.headers.get("location")).toBe(`${h.endpoint}/m/id-1`);
    const sent = ctx.apns.sent[0];
    expect(sent).toMatchObject({
      environment: "production",
      deviceToken: DEVICE_TOKEN,
      headers: {
        "apns-push-type": "alert",
        "apns-topic": "com.example.app",
        "apns-expiration": String(NOW + 120),
        "apns-priority": "10",
      },
    });
    const envelope = JSON.parse(sent?.payload ?? "") as { aps: unknown; wp: string };
    expect(envelope.aps).toEqual({
      alert: {
        title: "Nostr",
        "title-loc-key": "Nostr",
        body: "New notification",
        "loc-key": "New notification",
      },
      "mutable-content": 1,
    });
    expect(sent?.payload).not.toContain("hello");
    // The Notification Service Extension side.
    const clear = await decryptAes128gcm(wpOf(sent as { payload: string }), device.ua, device.auth);
    expect(utf8Decode(clear)).toBe(plaintext);
  });

  it("never answers a push Apple took as failed: the gateway would send it again", async () => {
    const h = await issue(ctx);
    ctx.store.used = () => {
      throw new Error("disk full");
    };
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.logs.join("\n")).toContain("could not note a delivery");
  });

  it("maps TTL 0 and non-high urgency", async () => {
    const h = await issue(ctx);
    await push(ctx, h.endpoint, { ttl: "0", urgency: "normal" });
    expect(ctx.apns.sent[0]?.headers).toMatchObject({
      "apns-expiration": "0",
      "apns-priority": "5",
    });
  });

  it("answers 401 to whoever does not hold the gateway's key, whether or not the handle exists", async () => {
    const h = await issue(ctx);
    const unconfirmed = await call(ctx, "POST", "/v1/handles", {
      device_token: DEVICE_TOKEN,
      vapid_public_key: ctx.vapid.publicKey,
    });
    ctx.apns.sent.length = 0;
    const stranger = await generateVapidKeys();
    const refused = [
      await push(ctx, h.endpoint, { vapid: null }),
      await push(ctx, h.endpoint, { authorization: "vapid t=x.y.z, k=AAAA" }),
      await push(ctx, h.endpoint, { vapid: stranger }),
      await push(ctx, `${ctx.config.origin}/v1/apns/production/nope`, { vapid: stranger }),
      await push(ctx, `${ctx.config.origin}/v1/apns/production/nope`),
      await push(ctx, h.endpoint.replace("/production/", "/sandbox/")),
      await push(ctx, (unconfirmed.body as { endpoint: string }).endpoint),
    ];
    for (const r of refused) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual(refused[0]?.body);
    }
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("checks the VAPID audience and expiry", async () => {
    const h = await issue(ctx);
    const { vapidAuthorization } = await import("@nostr-push/protocol/webpush");
    const wrongAud = await vapidAuthorization(
      "https://other.example.com/x",
      ctx.vapid,
      "mailto:a@example.com",
      { now: NOW },
    );
    expect((await push(ctx, h.endpoint, { authorization: wrongAud })).status).toBe(401);
    const expired = await vapidAuthorization(h.endpoint, ctx.vapid, "mailto:a@example.com", {
      now: NOW - 90000,
    });
    expect((await push(ctx, h.endpoint, { authorization: expired })).status).toBe(401);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("answers 410 for a revoked handle only to an authenticated delivery", async () => {
    const h = await issue(ctx);
    const auth = { authorization: `Bearer ${h.handle_secret}` };
    expect((await call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, auth)).status).toBe(
      204,
    );
    expect((await push(ctx, h.endpoint, { vapid: null })).status).toBe(401);
    expect((await push(ctx, h.endpoint, { vapid: await generateVapidKeys() })).status).toBe(401);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("requires aes128gcm, TTL and a body", async () => {
    const h = await issue(ctx);
    expect((await push(ctx, h.endpoint, { encoding: "aesgcm" })).status).toBe(415);
    expect((await push(ctx, h.endpoint, { ttl: null })).status).toBe(400);
    expect((await push(ctx, h.endpoint, { urgency: "urgent" })).status).toBe(400);
    expect((await push(ctx, h.endpoint, { body: new Uint8Array() })).status).toBe(400);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("answers 413 without forwarding when the envelope exceeds the APNs limit", async () => {
    const h = await issue(ctx);
    const r = await push(ctx, h.endpoint, { plaintext: "x".repeat(3050) });
    expect(r.status).toBe(413);
    expect(ctx.apns.sent).toHaveLength(0);
    // Bodies above the HTTP limit are refused while reading.
    expect((await push(ctx, h.endpoint, { body: new Uint8Array(5000) })).status).toBe(413);
    // The gateway's default max_payload_bytes (2400) fits.
    expect((await push(ctx, h.endpoint, { plaintext: "x".repeat(2380) })).status).toBe(201);
  });
});

describe("APNs response mapping (GUIDE §3)", () => {
  it("maps APNs 410 to 410 and keeps answering 410 until the token is updated", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push({ status: 410, reason: "Unregistered" });
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect(ctx.apns.sent).toHaveLength(1);
    const r = await call(
      ctx,
      "PUT",
      `/v1/handles/${h.handle}/token`,
      { device_token: "cd".repeat(32) },
      { authorization: `Bearer ${h.handle_secret}` },
    );
    expect(r.status).toBe(202);
    // Still 410 until the new token's possession check completes.
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect((await verify(ctx, h)).status).toBe(200);
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.apns.sent.at(-1)?.deviceToken).toBe("cd".repeat(32));
  });

  it("answers 503 instead of 410 when the token changed while the request was in flight", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push(() => {
      ctx.store.setChallenge(h.handle, "ef".repeat(32), "hash", NOW + 600);
      ctx.store.completeChallenge(h.handle, NOW);
      return { status: 400, reason: "BadDeviceToken" };
    });
    const r = await push(ctx, h.endpoint);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("1");
    expect((await push(ctx, h.endpoint)).status).toBe(201);
  });

  it("keeps a device token the app gave after the time of Apple's 410", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push(
      { status: 410, reason: "Unregistered", goneAt: NOW - 1 },
      { status: 200 },
      { status: 410, reason: "Unregistered", goneAt: NOW },
    );
    const r = await push(ctx, h.endpoint);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("300");
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
  });

  it("scopes a device-token 429 to its handle", async () => {
    const a = await issue(ctx);
    const b = await issue(ctx);
    ctx.apns.answers.push({ status: 429, reason: "TooManyRequests", retryAfter: 120 });
    const r = await push(ctx, a.endpoint);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("120");
    const again = await push(ctx, a.endpoint);
    expect(again.status).toBe(429);
    expect(ctx.apns.sent).toHaveLength(1);
    expect((await push(ctx, b.endpoint)).status).toBe(201);
    ctx.now.t += 121;
    expect((await push(ctx, a.endpoint)).status).toBe(201);
  });
});

describe("logging", () => {
  it("never logs bodies, device tokens, secrets or raw handles", async () => {
    const device = await newDevice();
    const h = await issue(ctx, { recipient: TEST_PUBKEYS.recipient, p256dh: device.p256dh });
    await push(ctx, h.endpoint, { device, plaintext: '{"preview":"secret text"}' });
    ctx.apns.answers.push({ status: 410, reason: "Unregistered" });
    await push(ctx, h.endpoint, { device });
    const all = ctx.logs.join("\n");
    expect(ctx.logs.length).toBeGreaterThan(0);
    for (const needle of [
      h.handle,
      h.handle_secret,
      DEVICE_TOKEN,
      TEST_PUBKEYS.recipient,
      device.p256dh,
      ctx.vapid.publicKey,
      "secret text",
      JSON.parse(ctx.apns.sent[0]?.payload ?? "{}").wp,
    ]) {
      expect(all).not.toContain(needle);
    }
  });
});

describe("device possession", () => {
  const issueOnly = async () => {
    const r = await call(ctx, "POST", "/v1/handles", {
      device_token: DEVICE_TOKEN,
      vapid_public_key: ctx.vapid.publicKey,
    });
    expect(r.status).toBe(201);
    return r.body as { handle: string; handle_secret: string; endpoint: string };
  };

  it("sends a silent challenge and withholds proofs and delivery until it is answered", async () => {
    const h = await issueOnly();
    expect(h).not.toHaveProperty("bridge_proof");
    const challenge = ctx.apns.sent[0];
    expect(challenge?.deviceToken).toBe(DEVICE_TOKEN);
    expect(challenge?.headers["apns-push-type"]).toBe("background");
    expect(JSON.parse(challenge?.payload ?? "{}").aps).toEqual({ "content-available": 1 });
    // Unverified: no proof, no forwarding.
    const device = await newDevice();
    const proofReq = { recipient: TEST_PUBKEYS.bob, p256dh: device.p256dh };
    const bearer = { authorization: `Bearer ${h.handle_secret}` };
    expect(
      (await call(ctx, "POST", `/v1/handles/${h.handle}/proof`, proofReq, bearer)).status,
    ).toBe(409);
    expect((await push(ctx, h.endpoint)).status).toBe(401);
    expect(ctx.apns.sent).toHaveLength(1);
    // The answer needs the handle secret and the code.
    expect((await verify(ctx, { ...h, handle_secret: "wrong" })).status).toBe(401);
    expect((await verify(ctx, h, proofReq, "not-the-code")).status).toBe(403);
    expect(
      (await verify(ctx, h, { recipient: "AB".repeat(32), p256dh: device.p256dh })).status,
    ).toBe(400);
    const ok = await verify(ctx, h, proofReq);
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty("bridge_proof");
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    // Single use.
    expect((await verify(ctx, h)).status).toBe(403);
  });

  it("drops a challenge after too many wrong codes or when it expires", async () => {
    const h = await issueOnly();
    const code = lastChallenge(ctx);
    for (let i = 0; i < 5; i++) {
      expect((await verify(ctx, h, {}, `wrong-${i}`)).status).toBe(403);
    }
    expect((await verify(ctx, h, {}, code)).status).toBe(403);
    const h2 = await issueOnly();
    ctx.now.t += 601;
    expect((await verify(ctx, h2)).status).toBe(403);
  });

  it("refuses a device token APNs rejects and keeps no handle", async () => {
    ctx.apns.answers.push({ status: 400, reason: "BadDeviceToken" });
    const r = await call(ctx, "POST", "/v1/handles", {
      device_token: DEVICE_TOKEN,
      vapid_public_key: ctx.vapid.publicKey,
    });
    expect(r).toMatchObject({ status: 400, body: { error: "device_token" } });
    expect(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM handles").get()).toEqual({ n: 0 });
  });

  it("does not let a handle secret alone point the handle at another device", async () => {
    const h = await issue(ctx);
    const other = "cd".repeat(32);
    const r = await call(
      ctx,
      "PUT",
      `/v1/handles/${h.handle}/token`,
      { device_token: other },
      { authorization: `Bearer ${h.handle_secret}` },
    );
    expect(r.status).toBe(202);
    expect(ctx.apns.sent.at(-1)).toMatchObject({
      deviceToken: other,
      headers: { "apns-push-type": "background" },
    });
    // Without the code, alerts still go to the verified device only.
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.apns.sent.at(-1)?.deviceToken).toBe(DEVICE_TOKEN);
    expect((await verify(ctx, h, {}, "guess")).status).toBe(403);
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.apns.sent.at(-1)?.deviceToken).toBe(DEVICE_TOKEN);
    // With the code (the other device received it), the mapping moves.
    expect((await verify(ctx, h)).status).toBe(200);
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.apns.sent.at(-1)?.deviceToken).toBe(other);
  });
});

describe("authentication before body size", () => {
  it("answers 401, not 413, to an unauthenticated oversized delivery", async () => {
    const h = await issue(ctx);
    const big = new Uint8Array(ctx.config.maxBodyBytes + 1024);
    expect((await push(ctx, h.endpoint, { body: big, vapid: null })).status).toBe(401);
    expect(
      (await push(ctx, h.endpoint, { body: big, vapid: await generateVapidKeys() })).status,
    ).toBe(401);
    expect((await push(ctx, h.endpoint, { body: big })).status).toBe(413);
    expect(ctx.apns.sent).toHaveLength(0);
  });
});
