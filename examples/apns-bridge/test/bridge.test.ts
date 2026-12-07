import { getPublicKey, utf8Decode, verifyBridgeProof } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm, generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FALLBACK_ALERT } from "../src/bridge.ts";
import {
  APP_TOKEN,
  type Ctx,
  call,
  DEVICE_TOKEN,
  issue,
  NOW,
  newDevice,
  push,
  setup,
  wpOf,
} from "./support.ts";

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

  it("requires app authentication to issue a handle", async () => {
    const body = { device_token: DEVICE_TOKEN, vapid_public_key: ctx.vapid.publicKey };
    expect((await call(ctx, "POST", "/v1/handles", body)).status).toBe(401);
    expect(
      (await call(ctx, "POST", "/v1/handles", body, { authorization: "Bearer wrong" })).status,
    ).toBe(401);
  });

  it("validates issuance input", async () => {
    const auth = { authorization: `Bearer ${APP_TOKEN}` };
    const base = { device_token: DEVICE_TOKEN, vapid_public_key: ctx.vapid.publicKey };
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, device_token: "xyz" }, "device_token"],
      [{ ...base, vapid_public_key: "AAAA" }, "vapid_public_key"],
      [{ ...base, environment: "staging" }, "environment"],
      [{ ...base, recipient: "AB".repeat(32), p256dh: ctx.vapid.publicKey }, "proof_input"],
    ];
    for (const [b, code] of cases) {
      const r = await call(ctx, "POST", "/v1/handles", b, auth);
      expect(r).toMatchObject({ status: 400, body: { error: code } });
    }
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
    expect(envelope.aps).toEqual({ alert: FALLBACK_ALERT, "mutable-content": 1 });
    expect(sent?.payload).not.toContain("hello");
    // The Notification Service Extension side.
    const clear = await decryptAes128gcm(wpOf(sent as { payload: string }), device.ua, device.auth);
    expect(utf8Decode(clear)).toBe(plaintext);
  });

  it("maps TTL 0 and non-high urgency", async () => {
    const h = await issue(ctx);
    await push(ctx, h.endpoint, { ttl: "0", urgency: "normal" });
    expect(ctx.apns.sent[0]?.headers).toMatchObject({
      "apns-expiration": "0",
      "apns-priority": "5",
    });
  });

  it("rejects deliveries without valid VAPID before forwarding (401/403)", async () => {
    const h = await issue(ctx);
    expect((await push(ctx, h.endpoint, { vapid: null })).status).toBe(401);
    expect((await push(ctx, h.endpoint, { authorization: "vapid t=x.y.z, k=AAAA" })).status).toBe(
      401,
    );
    const other = await generateVapidKeys();
    expect((await push(ctx, h.endpoint, { vapid: other })).status).toBe(403);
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
    expect((await push(ctx, h.endpoint, { vapid: await generateVapidKeys() })).status).toBe(403);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("answers 404 for an unknown handle or environment after authentication", async () => {
    const h = await issue(ctx);
    const sandbox = h.endpoint.replace("/production/", "/sandbox/");
    expect((await push(ctx, sandbox)).status).toBe(404);
    expect((await push(ctx, `${ctx.config.origin}/v1/apns/production/nope`)).status).toBe(404);
    expect(
      (await push(ctx, `${ctx.config.origin}/v1/apns/production/nope`, { vapid: null })).status,
    ).toBe(401);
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
    expect(r.status).toBe(204);
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    expect(ctx.apns.sent[1]?.deviceToken).toBe("cd".repeat(32));
  });

  it("answers 503 instead of 410 when the token changed while the request was in flight", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push(() => {
      ctx.store.updateToken(h.handle, "ef".repeat(32));
      return { status: 400, reason: "BadDeviceToken" };
    });
    const r = await push(ctx, h.endpoint);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("1");
    expect((await push(ctx, h.endpoint)).status).toBe(201);
  });

  it("maps BadDeviceToken to 410", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push({ status: 400, reason: "BadDeviceToken" });
    expect((await push(ctx, h.endpoint)).status).toBe(410);
  });

  it.each([
    [{ status: 400, reason: "DeviceTokenNotForTopic" }, 502],
    [{ status: 403, reason: "InvalidProviderToken" }, 502],
    [{ status: 404, reason: "BadPath" }, 502],
    [{ status: 413, reason: "PayloadTooLarge" }, 413],
    [{ status: 500, reason: "InternalServerError" }, 503],
    [{ status: 503, reason: "ServiceUnavailable", retryAfter: 7 }, 503],
    [{ status: 429, reason: "TooManyProviderTokenUpdates" }, 503],
  ])("maps APNs %j to %i", async (answer, expected) => {
    const h = await issue(ctx);
    ctx.apns.answers.push(answer);
    const r = await push(ctx, h.endpoint);
    expect(r.status).toBe(expected);
    if (expected === 503) {
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    }
  });

  it("maps a network failure to 503", async () => {
    const h = await issue(ctx);
    ctx.apns.answers.push(new Error("connect ECONNREFUSED"));
    expect((await push(ctx, h.endpoint)).status).toBe(503);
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
