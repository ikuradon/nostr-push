import {
  diagnosticsSchema,
  entrySchema,
  finalizeEvent,
  generateSecretKey,
  hexToBytes,
  metadataSchema,
  OPT_IN_CATEGORIES,
  settingsSchema,
  signBridgeProof,
  validate,
} from "@nostr-push/protocol";
import { BRIDGE_PROOF_VECTOR, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, note, sleep } from "./support/harness.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.start({
    limits: { max_subscriptions_per_pubkey: 3 },
    pushOrigins: [],
  });
});

afterAll(async () => {
  await h.close();
});

/** Push origins are set per test through the live config object. */
const allowPushOrigin = (proofOrigin?: string) => {
  h.gateway.config.pushOrigins = [
    { origin: h.push.origin },
    ...(proofOrigin ? [{ origin: proofOrigin, proof: true }] : []),
  ];
};

describe("discovery and CORS", () => {
  it("serves metadata", async () => {
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const meta = (await res.json()) as Record<string, unknown>;
    expect(validate(metadataSchema, meta).ok).toBe(true);
    expect(meta).toMatchObject({
      version: "1",
      api: "https://push.example.com/v1",
      watches_external: false,
      accepts_nip9a: false,
      attached_relays: [h.relay.url],
      features: [],
    });
    // `none` is no longer a sender filter value (a category is off by leaving it out).
    expect((meta.preferences as { from: string[] }).from).toEqual(["all", "follows"]);
  });

  it("answers preflight on every route without auth", async () => {
    for (const path of [
      "/subscriptions",
      "/subscriptions/x",
      "/subscriptions/x/renew",
      "/subscriptions/x/endpoint",
    ]) {
      const res = await fetch(h.api(path), { method: "OPTIONS" });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
      expect(res.headers.get("access-control-allow-methods")).toMatch(/OPTIONS/);
      expect(res.headers.get("access-control-expose-headers")).toBe("Retry-After");
    }
    const m = await fetch(h.api("/subscriptions/x/endpoint"), { method: "OPTIONS" });
    expect(m.headers.get("access-control-allow-methods")).toBe("PUT, OPTIONS");
  });
});

describe("registration", () => {
  it("creates, re-creates with a new token, and rejects the old token", async () => {
    allowPushOrigin();
    const dev = await h.push.device("api-1");
    const created = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: `${h.vapid.publicKey}`,
      create_id: "AAAAAAAAAAAAAAAAAAAAAA",
      label: "Phone",
      relays: {
        attached: true,
        dm_relays: true,
        nip9a: [{ url: "wss://relay.example.net/", d: "x" }],
      },
    });
    expect(created.status).toBe(201);
    expect(validate(settingsSchema, created.body).ok).toBe(true);
    expect(created.body).toMatchObject({
      status: "active",
      generation: 1,
      create_id: "AAAAAAAAAAAAAAAAAAAAAA",
      unsupported: ["dm_relays", "nip9a"],
      relays: { attached: true, dm_relays: false, nip9a: [] },
      preferences: { categories: ["reply", "mention", "repost", "reaction"], from: "all" },
      endpoint_origin: h.push.origin,
      callbacks: {},
    });
    expect(JSON.stringify(created.body)).not.toContain(dev.endpoint);
    const id = created.body?.id as string;
    const token1 = created.body?.token as string;

    const again = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      label: "Changed",
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id, label: "Phone", generation: 1 });
    expect(again.body?.token).not.toBe(token1);

    const old = await h.bearer(token1, "POST", `/subscriptions/${id}/renew`, {});
    expect(old.status).toBe(401);
    expect(old.body?.error).toBe("invalid_token");
    const renewed = await h.bearer(
      again.body?.token as string,
      "POST",
      `/subscriptions/${id}/renew`,
      {
        expires_at: 9999999999,
      },
    );
    expect(renewed.status).toBe(200);
    expect(renewed.body?.expires_at).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + 30 * 86400 + 5,
    );
  });

  it("enforces generation on PATCH and hides other signers' subscriptions", async () => {
    allowPushOrigin();
    const dev = await h.push.device("api-2");
    const s = await h.subscribe(alice, dev);
    const stale = await h.nip98(alice, "PATCH", `/subscriptions/${s.id}`, {
      generation: 1,
      label: "x",
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "generation", generation: 1 });
    const okPatch = await h.nip98(alice, "PATCH", `/subscriptions/${s.id}`, {
      generation: 2,
      label: "Laptop",
      preferences: { categories: ["dm"] },
    });
    expect(okPatch.status).toBe(200);
    expect(okPatch.body).toMatchObject({
      generation: 2,
      label: "Laptop",
      preferences: { categories: ["dm"], from: "all", mutes: {}, public_mute_list: true },
    });
    const cleared = await h.nip98(alice, "PATCH", `/subscriptions/${s.id}`, {
      generation: 3,
      label: null,
    });
    expect(cleared.body).toMatchObject({ label: null, preferences: { categories: ["dm"] } });
    expect((await h.nip98(bob, "GET", `/subscriptions/${s.id}`)).status).toBe(404);
    expect((await h.nip98(alice, "GET", `/subscriptions/${s.id}`)).status).toBe(200);
    const list = await h.nip98(alice, "GET", "/subscriptions");
    for (const e of (list.body?.subscriptions ?? []) as unknown[]) {
      expect(validate(entrySchema, e).ok).toBe(true);
    }
  });

  it("accepts the legacy from none from older clients as category off", async () => {
    allowPushOrigin();
    const dev = await h.push.device("api-none");
    const created = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      preferences: {
        categories: ["reply", "reaction"],
        from: { reaction: "none", reply: "follows" },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body?.preferences).toEqual({
      categories: ["reply"],
      from: { reply: "follows" },
      mutes: {},
      public_mute_list: true,
    });
    const id = created.body?.id as string;
    const patched = await h.nip98(alice, "PATCH", `/subscriptions/${id}`, {
      generation: 2,
      preferences: { categories: ["dm", "mention", "repost"], from: "none" },
    });
    expect(patched.status).toBe(200);
    expect(patched.body?.preferences).toMatchObject({ categories: ["dm"], from: "all" });
    expect(validate(settingsSchema, patched.body).ok).toBe(true);
    const reserved = await h.nip98(alice, "PATCH", `/subscriptions/${id}`, {
      generation: 3,
      preferences: { from: "followers" },
    });
    expect([reserved.status, reserved.body?.error]).toEqual([400, "preference"]);
    expect(
      (await h.bearer(created.body?.token as string, "DELETE", `/subscriptions/${id}`)).status,
    ).toBe(204);
  });

  it("rejects bad requests with the NIP's error codes", async () => {
    allowPushOrigin();
    const dev = await h.push.device("api-3");
    const base = { endpoint: dev.endpoint, keys: dev.keys, vapid_public_key: h.vapid.publicKey };
    const cases: [Record<string, unknown>, number, string][] = [
      [{ ...base, vapid_public_key: dev.keys.p256dh }, 400, "vapid_key"],
      [{ ...base, preferences: { categories: ["zap"] } }, 400, "preference"],
      [{ ...base, preferences: { mutes: { kinds: ["7"] } } }, 400, "preference"],
      [
        { ...base, preferences: { mutes: { pubkeys: Array(2001).fill("a".repeat(64)) } } },
        400,
        "too_many",
      ],
      [{ ...base, endpoint: "https://evil.example/push/1" }, 422, "endpoint"],
      [{ ...base, relays: { nip9a: [{ url: "https://not-a-relay/", d: "x" }] } }, 422, "relay"],
      [{ ...base, expires_at: 1 }, 400, "bad_request"],
      [{ ...base, lists: [{ ...note(bob, []), kind: 3 }] }, 400, "bad_request"],
      [{ endpoint: dev.endpoint }, 400, "bad_request"],
    ];
    for (const [body, status, code] of cases) {
      const r = await h.nip98(alice, "POST", "/subscriptions", body);
      expect([r.status, r.body?.error]).toEqual([status, code]);
    }
  });

  it("a category it does not judge is not offered, and nobody can turn it on", async () => {
    allowPushOrigin();
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    const { preferences } = (await res.json()) as { preferences: Record<string, string[]> };
    const offered = [...(preferences.categories ?? []), ...(preferences.opt_in_categories ?? [])];
    const sk = generateSecretKey();
    const sub = await h.subscribe(sk, await h.push.device("api-opt-in"));
    for (const c of OPT_IN_CATEGORIES.filter((name) => name !== "quote")) {
      expect(offered).not.toContain(c);
      expect(sub.preferences.categories).not.toContain(c);
      const change = { generation: 2, preferences: { categories: ["reply", c] } };
      const r = await h.nip98(sk, "PATCH", `/subscriptions/${sub.id}`, change);
      expect([r.status, r.body?.error]).toEqual([400, "preference"]);
    }
  });

  it("rejects replayed, stale and mismatched NIP-98", async () => {
    const path = "/subscriptions";
    const url = `https://push.example.com/v1${path}`;
    const ev = finalizeEvent(
      {
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["u", url],
          ["method", "GET"],
          ["d", "abcdefghijklmnop"],
        ],
        content: "",
      },
      alice,
    );
    const header = `Nostr ${Buffer.from(JSON.stringify(ev)).toString("base64")}`;
    const first = await fetch(h.api(path), { headers: { Authorization: header } });
    expect(first.status).toBe(200);
    const replay = await fetch(h.api(path), { headers: { Authorization: header } });
    expect(replay.status).toBe(401);
    const body = (await replay.json()) as Record<string, unknown>;
    expect(body.error).toBe("auth");
    expect(typeof body.time).toBe("number");
    const stale = finalizeEvent({ ...ev, created_at: ev.created_at - 400 }, alice);
    const r = await fetch(h.api(path), {
      headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(stale)).toString("base64")}` },
    });
    expect(r.status).toBe(401);
    expect((await fetch(h.api(path))).status).toBe(401);
  });

  it("limits subscriptions per pubkey (gone ones do not count)", async () => {
    allowPushOrigin();
    const results: number[] = [];
    for (let i = 0; i < 4; i++) {
      const dev = await h.push.device(`limit-${i}`);
      results.push(
        (
          await h.nip98(bob, "POST", "/subscriptions", {
            endpoint: dev.endpoint,
            keys: dev.keys,
            vapid_public_key: h.vapid.publicKey,
          })
        ).status,
      );
    }
    expect(results).toEqual([201, 201, 201, 429]);
    const list = await h.nip98(bob, "GET", "/subscriptions");
    const first = ((list.body?.subscriptions ?? []) as { id: string }[])[0]?.id as string;
    h.gateway.store.updateSubscription(first, { status: "gone" });
    const dev = await h.push.device("limit-4");
    const r = await h.nip98(bob, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(r.status).toBe(201);
  });

  it("replaces endpoints: endpoint_exists, origin change needs NIP-98", async () => {
    allowPushOrigin();
    const d1 = await h.push.device("ep-1");
    const d2 = await h.push.device("ep-2");
    const s1 = await h.subscribe(carol, d1);
    const s2 = await h.subscribe(carol, d2);
    const exists = await h.bearer(s1.token, "PUT", `/subscriptions/${s1.id}/endpoint`, {
      endpoint: d2.endpoint,
      keys: d2.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(exists.status).toBe(409);
    expect(exists.body).toMatchObject({ error: "endpoint_exists", id: s2.id });

    const other = "http://localhost:9/push/x";
    h.gateway.config.pushOrigins = [{ origin: h.push.origin }, { origin: "http://localhost:9" }];
    const bearerMove = await h.bearer(s1.token, "PUT", `/subscriptions/${s1.id}/endpoint`, {
      endpoint: other,
      keys: d1.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(bearerMove.body?.error).toBe("origin_change_requires_nip98");
    const signedMove = await h.nip98(carol, "PUT", `/subscriptions/${s1.id}/endpoint`, {
      endpoint: other,
      keys: d1.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(signedMove.status).toBe(200);
    expect(signedMove.body).toMatchObject({ status: "active" });
  });

  it("suppresses, rotates tokens, rate-limits tests and deletes", async () => {
    allowPushOrigin();
    const dev = await h.push.device("misc");
    const s = await h.subscribe(carol, dev);
    expect(
      (
        await h.bearer(s.token, "POST", `/subscriptions/${s.id}/suppress`, {
          ids: ["a".repeat(64)],
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await h.bearer(s.token, "POST", `/subscriptions/${s.id}/suppress`, {
          ids: Array(51).fill("a".repeat(64)),
        })
      ).body?.error,
    ).toBe("too_many");
    expect((await h.bearer(s.token, "POST", `/subscriptions/${s.id}/test`)).status).toBe(202);
    const again = await h.bearer(s.token, "POST", `/subscriptions/${s.id}/test`);
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBeTruthy();
    const rotated = await h.bearer(s.token, "POST", `/subscriptions/${s.id}/token`);
    const token = rotated.body?.token as string;
    expect((await h.bearer(s.token, "GET", `/subscriptions/${s.id}/relays`)).status).toBe(401);
    const diag = await h.bearer(token, "GET", `/subscriptions/${s.id}/relays`);
    expect(validate(diagnosticsSchema, diag.body).ok).toBe(true);
    expect((await h.bearer(token, "DELETE", `/subscriptions/${s.id}`)).status).toBe(204);
    expect((await h.bearer(token, "DELETE", `/subscriptions/${s.id}`)).status).toBe(404);
    expect((await h.nip98(carol, "DELETE", `/subscriptions/${s.id}`)).status).toBe(404);
  });

  it("answers 413 too_large over max_body_bytes", async () => {
    const big = "x".repeat(524289);
    const r = await fetch(h.api("/subscriptions"), { method: "POST", body: big });
    expect(r.status).toBe(413);
    expect(((await r.json()) as Record<string, unknown>).error).toBe("too_large");
  });

  it("checks bridge proofs for proof origins (422 / 503 / ok)", async () => {
    const bridgeOrigin = "http://127.0.0.1:1";
    allowPushOrigin(bridgeOrigin);
    const endpoint = `${bridgeOrigin}/v1/apns/production/h-1`;
    const dev = await h.push.device("bridge-dev");
    const body = { endpoint, keys: dev.keys, vapid_public_key: h.vapid.publicKey };
    // Key document unreachable (nothing listens on port 1).
    const unavailable = await h.nip98(alice, "POST", "/subscriptions", {
      ...body,
      bridge_proof: {
        pubkey: BRIDGE_PROOF_VECTOR.bridgePubkey,
        expires_at: 9999999999,
        sig: "0".repeat(128),
      },
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body?.error).toBe("bridge_unavailable");
    expect(unavailable.headers.get("retry-after")).toBeTruthy();
    expect((await h.nip98(alice, "POST", "/subscriptions", body)).body?.error).toBe("bridge_proof");
  });
});

describe("bridge proofs with a reachable key document", () => {
  it("accepts a valid proof and refuses a wrong recipient", async () => {
    const h2 = await createHarness();
    const bridgeOrigin = "https://bridge.example.org";
    await h2.start(
      { pushOrigins: [{ origin: bridgeOrigin, proof: true }] },
      { bridgeKeys: async () => ({ pubkeys: [BRIDGE_PROOF_VECTOR.bridgePubkey] }) },
    );
    try {
      const dev = await h2.push.device("b");
      const endpoint = `${bridgeOrigin}/v1/apns/production/h-2`;
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const proof = signBridgeProof(
        {
          endpoint,
          vapidPublicKey: h2.vapid.publicKey,
          recipient: TEST_PUBKEYS.alice,
          p256dh: dev.keys.p256dh,
          expiresAt,
        },
        hexToBytes(BRIDGE_PROOF_VECTOR.bridgeSecretKey),
      );
      const body = {
        endpoint,
        keys: dev.keys,
        vapid_public_key: h2.vapid.publicKey,
        bridge_proof: proof,
      };
      expect((await h2.nip98(bob, "POST", "/subscriptions", body)).body?.error).toBe(
        "bridge_proof",
      );
      expect((await h2.nip98(alice, "POST", "/subscriptions", body)).status).toBe(201);
    } finally {
      await h2.close();
    }
  });

  it("proofs with unknown keys do not make it fetch the document each time", async () => {
    const h2 = await createHarness();
    const bridgeOrigin = "https://bridge.example.org";
    // Behind, so that it can go on without leaving the 300 s of NIP-98.
    let clock = Math.floor(Date.now() / 1000) - 230;
    /** What the bridge publishes; `undefined`: it cannot be reached. */
    let published: string[] | undefined;
    let fetches = 0;
    await h2.start(
      { pushOrigins: [{ origin: bridgeOrigin, proof: true }] },
      {
        now: () => clock,
        bridgeKeys: async () => {
          fetches++;
          await sleep(20);
          if (!published) {
            throw new Error("unreachable");
          }
          return { pubkeys: published };
        },
      },
    );
    let n = 0;
    const create = async (sk: Uint8Array) => {
      const name = `u-${++n}`;
      const dev = await h2.push.device(name);
      const endpoint = `${bridgeOrigin}/v1/apns/production/${name}`;
      const r = await h2.nip98(alice, "POST", "/subscriptions", {
        endpoint,
        keys: dev.keys,
        vapid_public_key: h2.vapid.publicKey,
        bridge_proof: signBridgeProof(
          {
            endpoint,
            vapidPublicKey: h2.vapid.publicKey,
            recipient: TEST_PUBKEYS.alice,
            p256dh: dev.keys.p256dh,
            expiresAt: clock + 3600,
          },
          sk,
        ),
      });
      return [r.status, r.body?.error, r.headers.get("retry-after")];
    };
    const listed = hexToBytes(BRIDGE_PROOF_VECTOR.bridgeSecretKey);
    const refused = [422, "bridge_proof", null];
    try {
      // Away since the start: who is told to wait does not make the gateway knock again.
      expect(await create(carol)).toEqual([503, "bridge_unavailable", "60"]);
      clock += 20;
      expect(await create(carol)).toEqual([503, "bridge_unavailable", "40"]);
      expect(await create(listed)).toEqual([503, "bridge_unavailable", "40"]);
      expect(fetches).toBe(1);
      clock += 40;
      fetches = 0;
      published = [BRIDGE_PROOF_VECTOR.bridgePubkey];

      // The first look is fresh enough for an unknown key too.
      expect(await create(carol)).toEqual(refused);
      expect(fetches).toBe(1);
      // A key that came since is found by the next look, which everybody waits for.
      published = [BRIDGE_PROOF_VECTOR.bridgePubkey, TEST_PUBKEYS.carol];
      expect(await Promise.all([create(carol), create(carol)])).toEqual([
        [201, undefined, null],
        [201, undefined, null],
      ]);
      expect(fetches).toBe(2);
      // From then on the copy answers.
      for (let i = 0; i < 3; i++) {
        expect(await create(bob)).toEqual(refused);
      }
      expect((await create(listed))[0]).toBe(201);
      expect(fetches).toBe(2);

      // Five minutes later once more. Where that fails nobody knows: try later, not never.
      clock += 300;
      published = undefined;
      expect(await create(bob)).toEqual([503, "bridge_unavailable", "300"]);
      clock += 100;
      expect(await create(bob)).toEqual([503, "bridge_unavailable", "200"]);
      expect((await create(listed))[0]).toBe(201);
      expect(fetches).toBe(3);
    } finally {
      await h2.close();
    }
  });
});

describe("operations", () => {
  it("reports health and metrics", async () => {
    await h.ready();
    const health = await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`);
    expect(health.status).toBe(200);
    const metrics = await (await fetch(`http://127.0.0.1:${h.gateway.port}/metrics`)).text();
    expect(metrics).toContain("nostr_push_relay_last_event_age_seconds");
    expect(metrics).toContain("nostr_push_cursor_lag_seconds");
    expect(metrics).toContain("nostr_push_relay_caught_up");
  });

  it("fails /healthz when the relay is gone; the public description still answers", async () => {
    const h3 = await createHarness();
    await h3.start();
    try {
      await h3.ready();
      // Monitors often ask with HEAD: the same status, no body.
      const ask = async (path: string, method: string) => {
        const res = await fetch(`http://127.0.0.1:${h3.gateway.port}${path}`, { method });
        return [res.status, res.headers.get("content-type"), (await res.text()).length > 0];
      };
      const description = "/.well-known/nostr-push.json";
      for (const [path, status] of [
        ["/healthz", 200],
        [description, 200],
      ] as const) {
        expect(await ask(path, "GET")).toEqual([status, "application/json", true]);
        expect(await ask(path, "HEAD")).toEqual([status, "application/json", false]);
      }
      expect((await ask("/v1/subscriptions/x/renew", "HEAD"))[0]).toBe(405);
      await h3.relay.stop();
      expect((await ask("/healthz", "GET"))[0]).toBe(503);
      expect((await ask("/healthz", "HEAD"))[0]).toBe(503);
      expect((await ask(description, "HEAD"))[0]).toBe(200);
    } finally {
      await h3.close();
    }
  });

  it("never logs pubkeys, endpoints, tokens or content", () => {
    const all = h.logs.join("\n");
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [TEST_PUBKEYS.alice, TEST_PUBKEYS.bob, "/push/", "Thanks", "hello"]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("review round 1: API edge cases", () => {
  it("re-creating an expired subscription before maintenance also stops its relay REQs", async () => {
    allowPushOrigin();
    const dev = await h.push.device("expiring-dev");
    const first = await h.nip98(carol, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      expires_at: Math.floor(Date.now() / 1000) + 2,
    });
    const oldId = first.body?.id as string;
    expect(h.gateway.watchers[0]?.hasSubscription(oldId)).toBe(true);
    await new Promise((r) => setTimeout(r, 3100));
    const again = await h.nip98(carol, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(again.status).toBe(201);
    expect(again.body?.id).not.toBe(oldId);
    expect(h.gateway.watchers[0]?.hasSubscription(oldId)).toBe(false);
    await h.bearer(again.body?.token as string, "DELETE", `/subscriptions/${again.body?.id}`);
  });

  it("revives a gone subscription as active on re-create, even if it was never activated", async () => {
    h.gateway.config.pushOrigins = undefined;
    try {
      const dev = await h.push.device("pending-dev");
      const created = await h.nip98(carol, "POST", "/subscriptions", {
        endpoint: dev.endpoint,
        keys: dev.keys,
        vapid_public_key: h.vapid.publicKey,
      });
      expect(created.body?.status).toBe("pending_activation");
      const id = created.body?.id as string;
      h.gateway.sender.markGone(h.gateway.store.getSubscription(id) as never);
      const revived = await h.nip98(carol, "POST", "/subscriptions", {
        endpoint: dev.endpoint,
        keys: dev.keys,
        vapid_public_key: h.vapid.publicKey,
      });
      expect(revived.status).toBe(200);
      // NIP-WP Re-create: "`gone` becomes `active`".
      expect(revived.body?.status).toBe("active");
      const row = h.gateway.store.getSubscription(id);
      expect(row?.status).toBe("active");
      expect(row?.activation_code).toBeNull();
      expect(h.gateway.watchers[0]?.hasSubscription(id)).toBe(true);
      await h.bearer(revived.body?.token as string, "DELETE", `/subscriptions/${id}`);
    } finally {
      allowPushOrigin();
    }
  });

  it("answers 4xx, not 500, to malformed paths, bodies and endpoints", async () => {
    allowPushOrigin();
    const bad = await fetch(`http://127.0.0.1:${h.gateway.port}/v1/subscriptions/%E0%A4%A`, {
      method: "DELETE",
    });
    expect(bad.status).toBe(400);
    const invalidUtf8 = await fetch(`http://127.0.0.1:${h.gateway.port}/v1/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]),
    });
    expect(invalidUtf8.status).toBe(400);
    const dev = await h.push.device("url-dev");
    const s = await h.subscribe(carol, dev);
    const put = await h.bearer(s.token, "PUT", `/subscriptions/${s.id}/endpoint`, {
      endpoint: "not a url",
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(put.status).toBe(422);
    expect(put.body?.error).toBe("endpoint");
    await h.bearer(s.token, "DELETE", `/subscriptions/${s.id}`);
  });
});

describe("PUT /endpoint re-checks authorisation at commit", () => {
  const bridgeOrigin = "https://bridge.example.org";
  const k1 = hexToBytes(BRIDGE_PROOF_VECTOR.bridgeSecretKey);
  const k2 = TEST_SECRET_KEYS.carol;

  const setup = async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let secondCall: () => void = () => {};
    const secondCallSeen = new Promise<void>((r) => {
      secondCall = r;
    });
    const h2 = await createHarness();
    await h2.start(
      { pushOrigins: [{ origin: bridgeOrigin, proof: true }, { origin: h2.push.origin }] },
      {
        bridgeKeys: async () => {
          calls++;
          if (calls === 1) {
            return { pubkeys: [BRIDGE_PROOF_VECTOR.bridgePubkey] };
          }
          // A proof by the rotated-in key forces a refetch, which is held open.
          secondCall();
          await gate;
          return { pubkeys: [BRIDGE_PROOF_VECTOR.bridgePubkey, TEST_PUBKEYS.carol] };
        },
      },
    );
    const dev = await h2.push.device("d");
    const proofFor = (endpoint: string, sk: Uint8Array) =>
      signBridgeProof(
        {
          endpoint,
          vapidPublicKey: h2.vapid.publicKey,
          recipient: TEST_PUBKEYS.alice,
          p256dh: dev.keys.p256dh,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
        sk,
      );
    const e1 = `${bridgeOrigin}/v1/apns/production/h-1`;
    const created = await h2.nip98(alice, "POST", "/subscriptions", {
      endpoint: e1,
      keys: dev.keys,
      vapid_public_key: h2.vapid.publicKey,
      bridge_proof: proofFor(e1, k1),
    });
    expect(created.status).toBe(201);
    const e2 = `${bridgeOrigin}/v1/apns/production/h-2`;
    // Same origin, bearer: allowed, but waits on the key document.
    const delayed = h2.bearer(
      created.body?.token as string,
      "PUT",
      `/subscriptions/${created.body?.id}/endpoint`,
      {
        endpoint: e2,
        keys: dev.keys,
        vapid_public_key: h2.vapid.publicKey,
        bridge_proof: proofFor(e2, k2),
      },
    );
    await secondCallSeen;
    return { h2, dev, created, delayed, release, e1 };
  };

  it("refuses a delayed bearer PUT after the token was rotated", async () => {
    const { h2, created, delayed, release, e1 } = await setup();
    try {
      const rotated = await h2.bearer(
        created.body?.token as string,
        "POST",
        `/subscriptions/${created.body?.id}/token`,
      );
      expect(rotated.status).toBe(200);
      release();
      const r = await delayed;
      expect(r.status).toBe(401);
      expect(r.body?.error).toBe("invalid_token");
      expect(h2.gateway.store.getSubscription(created.body?.id as string)?.endpoint).toBe(e1);
    } finally {
      release();
      await h2.close();
    }
  });

  it("refuses a delayed bearer PUT after a signed cross-origin move", async () => {
    const { h2, dev, created, delayed, release } = await setup();
    try {
      const moved = await h2.nip98(alice, "PUT", `/subscriptions/${created.body?.id}/endpoint`, {
        endpoint: dev.endpoint,
        keys: dev.keys,
        vapid_public_key: h2.vapid.publicKey,
      });
      expect(moved.status).toBe(200);
      release();
      const r = await delayed;
      expect(r.status).toBe(401);
      expect(r.body?.error).toBe("origin_change_requires_nip98");
      expect(h2.gateway.store.getSubscription(created.body?.id as string)?.endpoint).toBe(
        dev.endpoint,
      );
    } finally {
      release();
      await h2.close();
    }
  });
});
