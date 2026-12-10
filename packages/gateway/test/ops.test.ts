/**
 * Public-service operations: gateway-wide capacity caps, the configurable per-client rate
 * limit, and HTTP metrics by route and status.
 */
import { connect } from "node:net";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, makeConfig } from "../src/config.ts";
import { createHarness, type Harness } from "./support/harness.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;

const vapid = await generateVapidKeys();
const base = {
  origin: "https://push.example.com",
  secretKey: TEST_SECRET_KEYS.gateway,
  vapid: { ...vapid, subject: "mailto:admin@example.com" },
  attachedRelays: ["wss://relay.example.com"],
};
const env = (over: Record<string, string>) => ({
  GATEWAY_ORIGIN: "https://push.example.com",
  GATEWAY_SECRET_KEY: "11".repeat(32),
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
  VAPID_SUBJECT: "mailto:admin@example.com",
  ATTACHED_RELAYS: "wss://relay.example.com",
  LOG_SALT: "0123456789abcdef",
  ...over,
});

describe("ops configuration", () => {
  it("defaults: no capacity caps, 600 requests per minute", () => {
    const c = makeConfig(base);
    expect(c.capacity).toEqual({ maxSubscriptions: 0, maxPubkeys: 0 });
    expect(c.rateLimitPerMinute).toBe(600);
    expect(loadConfig(env({})).rateLimitPerMinute).toBe(600);
  });

  it("reads MAX_SUBSCRIPTIONS_TOTAL, MAX_PUBKEYS_TOTAL and RATE_LIMIT_PER_MINUTE", () => {
    const c = loadConfig(
      env({
        MAX_SUBSCRIPTIONS_TOTAL: "5000",
        MAX_PUBKEYS_TOTAL: "2000",
        RATE_LIMIT_PER_MINUTE: "120",
      }),
    );
    expect(c.capacity).toEqual({ maxSubscriptions: 5000, maxPubkeys: 2000 });
    expect(c.rateLimitPerMinute).toBe(120);
  });

  it("refuses bad values", () => {
    expect(() => loadConfig(env({ RATE_LIMIT_PER_MINUTE: "0" }))).toThrow(/RATE_LIMIT_PER_MINUTE/);
    expect(() => loadConfig(env({ RATE_LIMIT_PER_MINUTE: "-1" }))).toThrow();
    expect(() => loadConfig(env({ MAX_PUBKEYS_TOTAL: "x" }))).toThrow();
    expect(() => makeConfig({ ...base, capacity: { maxSubscriptions: 1.5 } })).toThrow(
      /MAX_SUBSCRIPTIONS_TOTAL/,
    );
  });
});

describe("ops", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const create = async (sk: Uint8Array, name: string) => {
    const dev = await h.push.device(name);
    const r = await h.nip98(sk, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    return { ...r, dev };
  };

  it("caps stored subscriptions gateway-wide; re-create and revival still pass", async () => {
    await h.start({ capacity: { maxSubscriptions: 2 } });
    const a1 = await create(alice, "a1");
    expect(a1.status).toBe(201);
    expect((await create(bob, "b1")).status).toBe(201);
    const refused = await create(carol, "c1");
    // A full service is "try later" (503), not `429 limit` ("delete your own subscriptions").
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({
      error: "capacity",
      message: "gateway subscription capacity reached",
    });
    expect(refused.headers.get("retry-after")).toBe("3600");
    // Same endpoint again: a re-create, not a new row.
    const again = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: a1.dev.endpoint,
      keys: a1.dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(again.status).toBe(200);
    // A gone subscription still counts (it can be revived without a new row).
    h.gateway.store.updateSubscription(a1.body?.id as string, { status: "gone" });
    expect((await create(carol, "c2")).status).toBe(503);
    const revived = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: a1.dev.endpoint,
      keys: a1.dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(revived.status).toBe(200);
    expect(revived.body).toMatchObject({ status: "active" });
    // Room again after a delete.
    const del = await h.bearer(
      revived.body?.token as string,
      "DELETE",
      `/subscriptions/${a1.body?.id}`,
    );
    expect(del.status).toBe(204);
    expect((await create(carol, "c3")).status).toBe(201);
  });

  it("caps distinct pubkeys; a known pubkey may add subscriptions", async () => {
    await h.start({ capacity: { maxPubkeys: 1 } });
    expect((await create(alice, "a1")).status).toBe(201);
    expect((await create(alice, "a2")).status).toBe(201);
    const refused = await create(bob, "b1");
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({
      error: "capacity",
      message: "gateway pubkey capacity reached",
    });
  });

  it("a client that goes away mid-body is not counted as a 500", async () => {
    await h.start();
    await new Promise<void>((resolve) => {
      const c = connect(h.gateway.port, "127.0.0.1", () => {
        c.write("POST /v1/subscriptions HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nab");
        setTimeout(() => {
          c.destroy();
          setTimeout(resolve, 200);
        }, 100);
      });
    });
    const text = h.gateway.metricsText();
    expect(text).not.toContain('status="500"');
    expect(text).not.toContain('route="/v1/subscriptions"');
    expect(h.logs.some((l) => l.includes("request failed"))).toBe(false);
    expect(h.logs.some((l) => l.includes("request aborted by the client"))).toBe(true);
  });

  it("rate limit per client is configurable; HTTP metrics by route, method and status", async () => {
    await h.start({ rateLimitPerMinute: 3 });
    const base = `http://127.0.0.1:${h.gateway.port}`;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await fetch(`${base}/.well-known/nostr-push.json`)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await fetch(`${base}/.well-known/nostr-push.json`);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await fetch(`${base}/no/such/route`).then((r) => r.status)).toBe(404);
    await fetch(`${base}/v1/subscriptions/abc`, { method: "OPTIONS" });
    const text = h.gateway.metricsText();
    expect(text).toContain("# TYPE nostr_push_http_requests_total counter");
    expect(text).toContain(
      'nostr_push_http_requests_total{method="GET",route="/.well-known/nostr-push.json",status="200"} 3',
    );
    expect(text).toContain(
      'nostr_push_http_requests_total{method="GET",route="/.well-known/nostr-push.json",status="429"} 2',
    );
    expect(text).toContain(
      'nostr_push_http_requests_total{method="GET",route="unmatched",status="404"} 1',
    );
    // The registered pattern, never the id from the path.
    expect(text).toContain(
      'nostr_push_http_requests_total{method="OPTIONS",route="/v1/subscriptions/:id",status="204"} 1',
    );
    expect(text).not.toContain("abc");
  });
});
