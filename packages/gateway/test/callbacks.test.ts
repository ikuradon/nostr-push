/** NIP-9A callbacks (GUIDE §1.5), end to end: the switch, the secret addresses, the challenge. */
import { readFileSync } from "node:fs";
import { generateSecretKey, isCallbackUrl, type Settings, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { CallingRelay, registration } from "./support/calling-relay.ts";
import { createHarness, type Harness } from "./support/harness.ts";

const { alice } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const R1 = "wss://one.example.com/";
const R2 = "wss://two.example.com/";

let h: Harness;
/** Seconds the gateway's clock is ahead. */
let ahead = 0;
const now = () => unixNow() + ahead;
const on = { acceptNip9a: true, limits: { max_subscriptions_per_pubkey: 100 } };

/** Every address given out in this file: none may stand in a log. */
const given = new Set<string>();

const here = (callback: string) =>
  callback.replace("https://push.example.com", `http://127.0.0.1:${h.gateway.port}`);
const get = (callback: string, query = "?challenge=abc") => fetch(`${here(callback)}${query}`);
const text = async (path: string) =>
  (await fetch(`http://127.0.0.1:${h.gateway.port}${path}`)).text();

type Asked = { url: string; d: string; refetch?: boolean };
const asked = (...urls: string[]): Asked[] => urls.map((url, i) => ({ url, d: `d${i}` }));

let n = 0;
/** A new registration of alice's with these NIP-9A relays. */
const subscribe = async (...urls: string[]): Promise<Settings & { token: string }> => {
  const s = await h.subscribe(alice, await h.push.device(`phone-${++n}`), {
    relays: { nip9a: asked(...urls) },
  });
  for (const c of Object.values(s.callbacks)) {
    given.add(c);
  }
  return s;
};
const read = async (id: string) =>
  (await h.nip98(alice, "GET", `/subscriptions/${id}`)).body as unknown as Settings;
const change = async (s: Settings, relays: Record<string, unknown>) => {
  const { generation } = await read(s.id);
  const r = await h.nip98(alice, "PATCH", `/subscriptions/${s.id}`, {
    generation: generation + 1,
    relays,
  });
  const callbacks = (r.body?.callbacks ?? {}) as Record<string, string>;
  for (const c of Object.values(callbacks)) {
    given.add(c);
  }
  return { ...r, callbacks };
};
const stateOf = async (s: Settings & { token: string }, url: string) => {
  const r = await h.bearer(s.token, "GET", `/subscriptions/${s.id}/relays`);
  const relays = r.body?.relays as { url: string; sources: string[]; state: object }[];
  return relays.find((x) => x.url === url);
};

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

describe("a gateway without the switch", () => {
  beforeAll(async () => {
    await h.start({}, { now });
  });

  it("answers byte for byte as before", async () => {
    const { config } = h.gateway;
    expect(await text("/.well-known/nostr-push.json")).toBe(
      JSON.stringify({
        version: "1",
        name: "Nostr Push Gateway",
        api: "https://push.example.com/v1",
        pubkey: config.pubkey,
        vapid_public_key: config.vapid.publicKey,
        retiring_vapid_keys: [],
        watches_external: false,
        accepts_nip9a: false,
        attached_relays: [h.relay.url],
        fallback_relays: [],
        push_origins: [{ origin: h.push.origin }],
        access: "open",
        payment_url: null,
        limits: {
          max_subscriptions_per_pubkey: 10,
          max_expiry_seconds: 2592000,
          max_extra_relays: 0,
          max_payload_bytes: 2400,
          max_mute_entries: 2000,
          max_suppress_ids: 50,
          max_body_bytes: 524288,
        },
        preferences: {
          categories: ["dm", "reply", "mention", "repost", "reaction"],
          opt_in_categories: ["quote"],
          from: ["all", "follows"],
          mutes: ["pubkeys", "words", "threads", "hashtags"],
          private_mutes: false,
        },
        features: [],
      }),
    );
    // More relays than any limit, and one twice: not looked at, only reported.
    const s = await subscribe(...Array(20).fill(R1));
    expect(s).toMatchObject({ unsupported: ["nip9a"], relays: { nip9a: [] }, callbacks: {} });
    const again = await read(s.id);
    expect(again).toMatchObject({ unsupported: [], relays: { nip9a: [] }, callbacks: {} });
    expect(await text(`/v1/9a/${"x".repeat(43)}?challenge=abc`)).toBe(
      '{"error":"not_found","message":"no such route"}',
    );
    expect(await text("/metrics")).not.toMatch(/9a|callback/);
  });
});

describe("a gateway that takes callbacks", () => {
  beforeEach(async () => {
    ahead = 0;
    const { acceptNip9a, rateLimitPerMinute } = h.gateway.config;
    if (!acceptNip9a || rateLimitPerMinute < 600) {
      await h.restart(on, { now });
    }
  });

  it("says so, and how many relays", async () => {
    expect(JSON.parse(await text("/.well-known/nostr-push.json"))).toMatchObject({
      accepts_nip9a: true,
      watches_external: false,
      limits: { max_nip9a_relays: 10 },
    });
    const ten = Array.from({ length: 10 }, (_, i) => `wss://r${i}.example.com/`);
    const s = await subscribe(...ten);
    expect(s.unsupported).toEqual([]);
    expect(Object.keys(s.callbacks)).toEqual(ten);
    const more = await change(s, { nip9a: asked(...ten, R1) });
    expect([more.status, more.body?.error]).toEqual([429, "limit"]);
    const twice = await change(s, { nip9a: asked(R1, "WSS://One.example.com:443") });
    expect([twice.status, twice.body?.error]).toEqual([400, "bad_request"]);
    expect(await read(s.id)).toMatchObject({ generation: 1, callbacks: s.callbacks });
  });

  it("gives each relay of each registration an address, shown whenever Settings are read", async () => {
    const s = await subscribe(R1, "wss://TWO.example.com");
    const other = await subscribe(R1);
    const all = [...Object.values(s.callbacks), ...Object.values(other.callbacks)];
    expect(new Set(all).size).toBe(3);
    for (const c of all) {
      expect(isCallbackUrl(c)).toBe(true);
      expect(c).toMatch(/^https:\/\/push\.example\.com\/v1\/9a\/[A-Za-z0-9_-]{43}$/);
    }
    expect(Object.keys(s.callbacks)).toEqual([R1, "wss://TWO.example.com"]);
    expect(s.relays.nip9a).toEqual([
      { url: R1, d: "d0", refetch: false },
      { url: "wss://TWO.example.com", d: "d1", refetch: false },
    ]);
    // Another spelling, order, `d` or consent is the same relay and keeps its address.
    const r = await change(s, { nip9a: [{ url: R2, d: "new", refetch: true }, ...asked(R1)] });
    expect(r.body).toMatchObject({
      callbacks: { [R1]: s.callbacks[R1], [R2]: s.callbacks["wss://TWO.example.com"] },
      relays: { nip9a: [{ url: R2, d: "new", refetch: true }, { url: R1 }] },
    });
    expect((await read(s.id)).callbacks).toEqual(r.callbacks);
    // A change of something else does not touch them.
    const label = await h.nip98(alice, "PATCH", `/subscriptions/${s.id}`, {
      generation: 3,
      label: "Phone",
    });
    expect(label.body?.callbacks).toEqual(r.callbacks);
  });

  it("a removed relay's address is gone for good, a new one comes with the relay", async () => {
    const s = await subscribe(R1, R2);
    const [first, second] = [s.callbacks[R1] as string, s.callbacks[R2] as string];
    expect((await get(first)).status).toBe(200);
    await change(s, { nip9a: asked(R2) });
    expect((await get(first)).status).toBe(404);
    const back = await change(s, { nip9a: asked(R1, R2) });
    const fresh = back.callbacks[R1] as string;
    expect(fresh).not.toBe(first);
    expect((await get(fresh)).status).toBe(200);
    expect((await get(first)).status).toBe(404);
    expect((await get(second)).status).toBe(200);

    await h.bearer(s.token, "DELETE", `/subscriptions/${s.id}`);
    expect((await get(second)).status).toBe(404);
    // Expired, before maintenance has looked.
    const short = await subscribe(R1);
    ahead = short.expires_at - unixNow();
    expect((await get(short.callbacks[R1] as string)).status).toBe(404);
  });

  it("answers a relay's challenge and says that it was verified", async () => {
    const s = await subscribe(R1, h.relay.url);
    const callback = s.callbacks[R1] as string;
    expect(await stateOf(s, R1)).toMatchObject({
      sources: ["nip9a"],
      state: { callback: "callback-pending" },
    });
    const relay = new CallingRelay(R1, here);
    const e = registration(alice, A, R1, "d0", callback);
    expect(await relay.take(e)).toEqual({ ok: true, message: "" });
    expect(await stateOf(s, R1)).toMatchObject({ state: { callback: "callback-verified" } });
    // An attached relay that calls as well keeps its one entry.
    expect(await stateOf(s, h.relay.url)).toMatchObject({
      sources: ["attached", "nip9a"],
      state: { callback: "callback-pending" },
    });

    const res = await get(callback, "?a=1&challenge=x%20y+z%2B%C3%A9&challenge=no");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("x y+z+é");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    for (const bad of ["", "?challenge=", "?challenge=%zz", `?challenge=${"x".repeat(4097)}`]) {
      expect((await get(callback, bad)).status).toBe(400);
    }
    // Without a known address nothing else of the request matters.
    expect((await get(`${callback}x`, "?challenge=%zz")).status).toBe(404);
  });

  it("answers as many challenges as a relay with many users asks, but strangers a few", async () => {
    await h.restart({ ...on, rateLimitPerMinute: 20 }, { now });
    const s = await subscribe(R1);
    const callback = s.callbacks[R1] as string;
    for (let i = 0; i < 60; i++) {
      expect((await get(callback)).status).toBe(200);
    }
    const guesses: number[] = [];
    for (let i = 0; i < 25; i++) {
      guesses.push((await get(`${callback}${i}`)).status);
    }
    expect([guesses[0], guesses.at(-1)]).toEqual([404, 429]);
    expect((await get(callback)).status).toBe(200);
  });

  it("turned off, it keeps the addresses and answers 503 until it is turned on again", async () => {
    const s = await subscribe(R1, R2);
    const [first, second] = [s.callbacks[R1] as string, s.callbacks[R2] as string];
    await h.restart({}, { now });
    const res = await get(first);
    expect([res.status, res.headers.get("retry-after")]).toEqual([503, "3600"]);
    expect((await get(`${first}x`)).status).toBe(404);
    expect(await read(s.id)).toMatchObject({
      unsupported: ["nip9a"],
      relays: { nip9a: [{ url: R1 }, { url: R2 }] },
      callbacks: s.callbacks,
    });
    // A client that changes another source names the relays it has; no new one is taken.
    const r = await change(s, { attached: false, nip9a: asked(R1, "wss://new.example.com/") });
    expect(r.body).toMatchObject({
      unsupported: ["nip9a"],
      relays: { attached: false, nip9a: [{ url: R1 }] },
      callbacks: { [R1]: first },
    });
    // What the user takes back is gone, whether the switch is on or off.
    expect((await get(second)).status).toBe(404);

    await h.restart(on, { now });
    expect((await get(first)).status).toBe(200);
    expect((await read(s.id)).unsupported).toEqual([]);
  });

  it("the database alone gives no address away; a new gateway key makes new ones", async () => {
    const s = await subscribe(R1);
    const old = s.callbacks[R1] as string;
    expect((await get(old)).status).toBe(200);
    h.gateway.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = readFileSync(h.dbPath, "latin1");
    expect(file).toContain(s.id);
    expect(file).not.toContain(old.slice(-43));

    await h.restart({ ...on, secretKey: generateSecretKey() }, { now });
    const { callbacks } = await read(s.id);
    expect(callbacks[R1]).not.toBe(old);
    expect((await get(old)).status).toBe(404);
    expect(await stateOf(s, R1)).toMatchObject({ state: { callback: "callback-pending" } });
    expect((await get(callbacks[R1] as string)).status).toBe(200);
  });

  it("no address stands in a log or a metric", async () => {
    const said = `${h.logs.join("\n")}\n${await text("/metrics")}`;
    expect(given.size).toBeGreaterThan(10);
    for (const c of given) {
      expect(said).not.toContain(c.slice(-43));
    }
    expect(said).toContain('route="/v1/9a/:secret"');
  });
});

describe("configuration", () => {
  const env = (over: Record<string, string>) =>
    loadConfig({
      GATEWAY_ORIGIN: "https://push.example.com",
      GATEWAY_SECRET_KEY: "11".repeat(32),
      VAPID_PUBLIC_KEY: h.vapid.publicKey,
      VAPID_PRIVATE_KEY: h.vapid.privateKey,
      VAPID_SUBJECT: "mailto:admin@example.com",
      ATTACHED_RELAYS: "wss://relay.example.com",
      LOG_SALT: "0123456789abcdef",
      ...over,
    });

  it("off by default; relays call https: only", () => {
    expect(env({}).acceptNip9a).toBe(false);
    const c = env({ ACCEPT_NIP9A: "1", MAX_NIP9A_RELAYS: "3" });
    expect([c.acceptNip9a, c.limits.max_nip9a_relays]).toEqual([true, 3]);
    expect(() => env({ ACCEPT_NIP9A: "1", GATEWAY_ORIGIN: "http://push.example.com" })).toThrow(
      /https:/,
    );
  });
});
