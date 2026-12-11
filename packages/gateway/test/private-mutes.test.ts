/**
 * Private mutes (design 263): off by default; with `PRIVATE_MUTES=1` a NIP-44 payload from the
 * user to the gateway pubkey is checked by decrypting it, stored as ciphertext only, and its `p`
 * tags mute senders. Nothing of it reaches logs, responses, metrics, diagnostics or admin
 * output. A key change clears stored payloads; turning the flag off keeps them unapplied.
 * Every user and sender key here is generated in the test.
 */
import { readFileSync } from "node:fs";
import { unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import { loadConfig, makeConfig } from "../src/config.ts";
import { PRIVATE_MUTES_KEY } from "../src/gateway.ts";
import { MAX_PAYLOAD_CHARS, PrivateMuteCache, readPrivateMutes } from "../src/private-mutes.ts";
import {
  createHarness,
  type Harness,
  note,
  TEST_METRICS_TOKEN,
  waitFor,
} from "./support/harness.ts";

const GATEWAY_PUBKEY = getPublicKey(TEST_SECRET_KEYS.gateway);

/** NIP-44 payload from `sk` to `to` (the gateway by default). */
const seal = (sk: Uint8Array, tags: unknown, to = GATEWAY_PUBKEY): string =>
  encrypt(JSON.stringify(tags), getConversationKey(sk, to));

const user = () => {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
};

describe("private mutes payloads", () => {
  it("the NIP-44 implementation matches the NIP-44 v2 test vector", () => {
    // NIP-44 vectors, "valid.encrypt_decrypt" #1 (public test data, keys 1 and 2).
    const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0));
    const ck = getConversationKey(key(1), getPublicKey(key(2)));
    expect(Buffer.from(ck).toString("hex")).toBe(
      "c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d",
    );
    const payload =
      "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb";
    expect(decrypt(payload, ck)).toBe("a");
  });

  const gw = generateSecretKey();
  const gwPk = getPublicKey(gw);
  const u = user();
  const m1 = user().pk;
  const m2 = user().pk;

  it("returns the valid p tags and ignores other tags", () => {
    const payload = seal(
      u.sk,
      [
        ["p", m1, "wss://relay.example.com"],
        ["word", "spoiler"],
        ["e", "ab"],
        ["p", "zz"],
        ["p", m2],
        ["t", "x"],
        ["p"],
      ],
      gwPk,
    );
    expect(readPrivateMutes(gw, u.pk, payload, 2000)).toEqual(new Set([m1, m2]));
  });

  it("refuses payloads for another key, from another sender, or not a tag array", () => {
    const other = user();
    expect(readPrivateMutes(gw, u.pk, seal(u.sk, [["p", m1]]), 10)).toBe("malformed");
    expect(readPrivateMutes(gw, u.pk, seal(other.sk, [["p", m1]], gwPk), 10)).toBe("malformed");
    for (const bad of [{ p: m1 }, [["p", 1]], ["p", m1], "x"]) {
      expect(readPrivateMutes(gw, u.pk, seal(u.sk, bad, gwPk), 10)).toBe("malformed");
    }
    const notJson = encrypt('[["p", secret', getConversationKey(u.sk, gwPk));
    expect(readPrivateMutes(gw, u.pk, notJson, 10)).toBe("malformed");
    expect(readPrivateMutes(gw, u.pk, "not base64 at all", 10)).toBe("malformed");
    expect(readPrivateMutes(gw, u.pk, "A".repeat(MAX_PAYLOAD_CHARS + 1), 10)).toBe("malformed");
  });

  it("counts p tags against the limit", () => {
    const tags = [m1, m2, user().pk].map((p) => ["p", p]);
    expect(readPrivateMutes(gw, u.pk, seal(u.sk, tags, gwPk), 2)).toBe("too_many");
    expect(readPrivateMutes(gw, u.pk, seal(u.sk, tags, gwPk), 3)).toBeInstanceOf(Set);
    // Repeats count: the limit is on valid p tags.
    const twice = [m1, m1, m1].map((p) => ["p", p]);
    expect(readPrivateMutes(gw, u.pk, seal(u.sk, twice, gwPk), 2)).toBe("too_many");
  });

  it("caches per payload, bounded by entries plus pubkeys, and forgets", () => {
    const errors: number[] = [];
    const cache = new PrivateMuteCache(gw, { maxCached: 3, onError: () => errors.push(1) });
    const a = seal(
      u.sk,
      [
        ["p", m1],
        ["p", m2],
      ],
      gwPk,
    );
    expect(cache.has("s1", u.pk, a, m1)).toBe(true);
    expect(cache.has("s1", u.pk, a, user().pk)).toBe(false);
    expect(cache.size).toEqual({ entries: 1, weight: 3 });
    const v = user();
    const b = seal(
      v.sk,
      [
        ["p", m1],
        ["p", m2],
      ],
      gwPk,
    );
    // Over the bound: the least recently used entry goes.
    expect(cache.has("s2", v.pk, b, m2)).toBe(true);
    expect(cache.size).toEqual({ entries: 1, weight: 3 });
    // A changed payload replaces the entry; a cleared one drops it.
    const c = seal(v.sk, [["p", m1]], gwPk);
    expect(cache.has("s2", v.pk, c, m2)).toBe(false);
    expect(cache.has("s2", v.pk, null, m1)).toBe(false);
    expect(cache.size).toEqual({ entries: 0, weight: 0 });
    // A stored payload that no longer decrypts applies as none and is counted once.
    const stale = seal(v.sk, [["p", m1]]);
    expect(cache.has("s3", v.pk, stale, m1)).toBe(false);
    expect(cache.has("s3", v.pk, stale, m1)).toBe(false);
    expect(errors).toHaveLength(1);
    cache.forget("s3");
    expect(cache.size.entries).toBe(0);
    // Also after its entry left the cache.
    expect(cache.has("s3", v.pk, stale, m1)).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it("entries without p tags count toward the bound; retain drops what is no longer stored", () => {
    const cache = new PrivateMuteCache(gw, { maxCached: 3 });
    const words = seal(u.sk, [["word", "x"]], gwPk);
    for (const id of ["a", "b", "c", "d"]) {
      expect(cache.has(id, u.pk, words, m1)).toBe(false);
    }
    expect(cache.size).toEqual({ entries: 3, weight: 3 });
    cache.retain(new Set(["c", "x"]));
    expect(cache.size).toEqual({ entries: 1, weight: 1 });
  });

  it("checks the length before decrypting (the extended format over 65,535 bytes)", () => {
    const big = Array.from({ length: 1000 }, () => ["p", user().pk]);
    const payload = seal(u.sk, big, gwPk);
    expect(payload.length).toBeGreaterThan(MAX_PAYLOAD_CHARS);
    expect(readPrivateMutes(gw, u.pk, payload, 5000)).toBe("malformed");
  });
});

describe("PRIVATE_MUTES setting", () => {
  it("is off unless set to 1, and needs a metrics token", async () => {
    const vapid = await generateVapidKeys();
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
    expect(loadConfig(env({})).privateMutes).toBe(false);
    expect(loadConfig(env({ PRIVATE_MUTES: "0" })).privateMutes).toBe(false);
    const token = "0123456789abcdef";
    expect(loadConfig(env({ PRIVATE_MUTES: "1", METRICS_TOKEN: token }))).toMatchObject({
      privateMutes: true,
      metricsToken: token,
    });
    expect(() => loadConfig(env({ PRIVATE_MUTES: "1" }))).toThrow(/needs METRICS_TOKEN/);
    expect(() => loadConfig(env({ PRIVATE_MUTES: "1", METRICS_TOKEN: "" }))).toThrow(
      /needs METRICS_TOKEN/,
    );
    expect(() => loadConfig(env({ METRICS_TOKEN: "short" }))).toThrow(/at least 16/);
    expect(loadConfig(env({})).metricsToken).toBeNull();
    // The message names the variable, never the value.
    try {
      loadConfig(env({ METRICS_TOKEN: "shortsecret" }));
    } catch (e) {
      expect(String(e)).not.toContain("shortsecret");
    }
    expect(() => loadConfig(env({ PRIVATE_MUTES: "yes" }))).toThrow(/PRIVATE_MUTES must be 0 or 1/);
    expect(
      makeConfig({
        origin: "https://push.example.com",
        secretKey: generateSecretKey(),
        vapid: { ...vapid, subject: "mailto:admin@example.com" },
        attachedRelays: ["wss://relay.example.com"],
      }).privateMutes,
    ).toBe(false);
  });
});

describe("gateway with private mutes", () => {
  let h: Harness;
  const alice = user();
  const muted = user();
  const friend = user();

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  /** Publishes a mention of alice from `from`; resolves when it was evaluated. */
  const mention = async (from: Uint8Array, content: string) => {
    const e = note(from, [["p", alice.pk]], content, unixNow());
    h.relay.publish(e);
    await waitFor(() => h.gateway.store.isSeen(sid, e.id), 8000, "evaluated");
    return e;
  };
  let sid = "";

  const fromOf = () => h.push.for("alice").map((p) => p.from);

  it("with private mutes, /metrics needs the metrics token", async () => {
    await h.start({ privateMutes: true });
    const url = `http://127.0.0.1:${h.gateway.port}/metrics`;
    const get = (auth?: string) => fetch(url, auth ? { headers: { authorization: auth } } : {});
    const anonymous = await get();
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("nostr_push_");
    expect((await get("Bearer wrong-token-of-some-length")).status).toBe(401);
    expect((await get(TEST_METRICS_TOKEN)).status).toBe(401);
    const ok = await get(`Bearer ${TEST_METRICS_TOKEN}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("nostr_push_http_requests_total");
  });

  it("is not advertised by default and a payload is refused", async () => {
    await h.start();
    expect(h.gateway.metadata().preferences.private_mutes).toBe(false);
    const dev = await h.push.device("alice");
    const res = await h.nip98(alice.sk, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      private_mutes: seal(alice.sk, [["p", muted.pk]]),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "preference" });
  });

  it("applies p mutes from create and PATCH, clears with null, and never shows the plaintext", async () => {
    await h.start({ privateMutes: true });
    expect(h.gateway.metadata()).toMatchObject({
      pubkey: GATEWAY_PUBKEY,
      preferences: { private_mutes: true },
    });
    const dev = await h.push.device("alice");
    // `silent` never sends, so its pubkey appears nowhere in the gateway but in the payload.
    const silent = user().pk;
    const payload = seal(alice.sk, [
      ["p", muted.pk],
      ["p", silent],
      ["word", "secretword"],
    ]);
    // public_mute_list off: private mutes still apply.
    const sub = await h.subscribe(alice.sk, dev, {
      private_mutes: payload,
      preferences: { public_mute_list: false },
    });
    sid = sub.id;
    expect(sub.has_private_mutes).toBe(true);
    expect(JSON.stringify(sub)).not.toContain(payload);
    await h.ready();

    await mention(muted.sk, "from muted");
    const ok = await mention(friend.sk, "from friend");
    await waitFor(() => fromOf().includes(friend.pk), 8000, "friend delivered");
    expect(fromOf()).not.toContain(muted.pk);
    expect(ok.id).toBeTruthy();

    // DB: the ciphertext only.
    const row = h.gateway.store.db
      .prepare("SELECT private_mutes FROM subscriptions WHERE id = ?")
      .get(sub.id) as { private_mutes: string };
    expect(row.private_mutes).toBe(payload);
    h.gateway.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = readFileSync(h.dbPath).toString("latin1");
    expect(file).not.toContain(silent);
    expect(file).not.toContain("secretword");
    // Nothing of the lists in logs, responses, diagnostics, metrics or admin output.
    const noLeak = async () => {
      const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
      const read = await h.nip98(alice.sk, "GET", `/subscriptions/${sub.id}`);
      const out: string[] = [];
      runAdmin(["--db", h.dbPath, "list"], { out: (l) => out.push(l), err: () => {}, env: {} });
      const seen = [
        ...h.logs,
        JSON.stringify(diag.body),
        JSON.stringify(read.body),
        h.gateway.metricsText(),
        ...out,
      ].join("\n");
      for (const secret of [muted.pk, silent, "secretword", payload]) {
        expect(seen).not.toContain(secret);
      }
    };
    await noLeak(); // while stored

    // PATCH to another list: applies at once (the cache follows the stored payload).
    const patched = await h.nip98(alice.sk, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 2,
      private_mutes: seal(alice.sk, [["p", friend.pk]]),
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ has_private_mutes: true, generation: 2 });
    await mention(friend.sk, "friend muted now");
    await mention(muted.sk, "muted no more");
    await waitFor(() => fromOf().includes(muted.pk), 8000, "muted delivered");
    expect(fromOf().filter((p) => p === friend.pk)).toHaveLength(1);

    // Cleared with null.
    const cleared = await h.nip98(alice.sk, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 3,
      private_mutes: null,
    });
    expect(cleared.body).toMatchObject({ has_private_mutes: false });
    expect(h.gateway.privateMutes.size.entries).toBe(0);
    await mention(friend.sk, "friend again");
    await waitFor(() => fromOf().filter((p) => p === friend.pk).length === 2, 8000, "friend");

    await noLeak();
  });

  it("applies to a kind 4 DM sender too", async () => {
    await h.start({ privateMutes: true });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice.sk, dev, {
      private_mutes: seal(alice.sk, [["p", muted.pk]]),
      preferences: { categories: ["dm", "mention"] },
    });
    sid = sub.id;
    await h.ready();
    const dm = note(muted.sk, [["p", alice.pk]], "x", unixNow(), 4);
    h.relay.publish(dm);
    await waitFor(() => h.gateway.store.isSeen(sid, dm.id), 8000, "dm evaluated");
    await mention(friend.sk, "after");
    await waitFor(() => fromOf().includes(friend.pk), 8000, "friend delivered");
    expect(h.push.for("alice").filter((p) => p.category === "dm")).toHaveLength(0);
  });

  it("refuses bad payloads with fixed messages and stores nothing", async () => {
    await h.start({ privateMutes: true, limits: { max_mute_entries: 2 } });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice.sk, dev);
    const other = user();
    const notJson = encrypt('[["p","plainleak', getConversationKey(alice.sk, GATEWAY_PUBKEY));
    const cases: [unknown, string][] = [
      ["!!!", "bad_request"],
      [seal(alice.sk, [["p", muted.pk]], getPublicKey(generateSecretKey())), "bad_request"],
      [seal(other.sk, [["p", muted.pk]]), "bad_request"],
      [notJson, "bad_request"],
      [seal(alice.sk, { p: muted.pk }), "bad_request"],
      [
        seal(
          alice.sk,
          [muted.pk, friend.pk, other.pk].map((p) => ["p", p]),
        ),
        "too_many",
      ],
      ["A".repeat(MAX_PAYLOAD_CHARS + 4), "bad_request"],
    ];
    let generation = 1;
    for (const [payload, error] of cases) {
      const res = await h.nip98(alice.sk, "PATCH", `/subscriptions/${sub.id}`, {
        generation: generation + 1,
        private_mutes: payload,
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error });
      expect(JSON.stringify(res.body)).not.toMatch(/plainleak|[0-9a-f]{64}/);
    }
    // A create that inserts is refused too.
    const dev2 = await h.push.device("alice-phone");
    const created = await h.nip98(alice.sk, "POST", "/subscriptions", {
      endpoint: dev2.endpoint,
      keys: dev2.keys,
      vapid_public_key: h.vapid.publicKey,
      private_mutes: notJson,
    });
    expect(created.status).toBe(400);
    expect(h.gateway.store.findByEndpoint(alice.pk, dev2.endpoint)).toBeUndefined();
    generation = (await h.nip98(alice.sk, "GET", `/subscriptions/${sub.id}`)).body
      ?.generation as number;
    expect(generation).toBe(1);
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBeNull();
    expect(h.logs.join("\n")).not.toContain("plainleak");
  });

  it("a re-create keeps the stored payload and ignores the body", async () => {
    await h.start({ privateMutes: true });
    const dev = await h.push.device("alice");
    const first = seal(alice.sk, [["p", muted.pk]]);
    const sub = await h.subscribe(alice.sk, dev, { private_mutes: first });
    const again = await h.subscribe(alice.sk, dev, {
      private_mutes: seal(alice.sk, [["p", friend.pk]]),
    });
    expect(again.id).toBe(sub.id);
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBe(first);
    // An expired row not yet collected: the payload is checked before anything is deleted.
    h.gateway.store.updateSubscription(sub.id, { expires_at: h.gateway.now() - 1 });
    const bad = await h.nip98(alice.sk, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      private_mutes: "!!!",
    });
    expect(bad.status).toBe(400);
    expect(h.gateway.store.getSubscription(sub.id)).toBeTruthy();
    h.gateway.store.updateSubscription(sub.id, { expires_at: h.gateway.now() + 3600 });
    // Not even checked: a payload for a retired gateway key renews like any re-create.
    const retired = await h.subscribe(alice.sk, dev, {
      private_mutes: seal(alice.sk, [["p", friend.pk]], getPublicKey(generateSecretKey())),
    });
    expect(retired).toMatchObject({ id: sub.id, has_private_mutes: true });
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBe(first);
  });

  it("flag off stops applying and keeps payloads; on again applies them", async () => {
    await h.start({ privateMutes: true });
    const dev = await h.push.device("alice");
    const payload = seal(alice.sk, [["p", muted.pk]]);
    const sub = await h.subscribe(alice.sk, dev, { private_mutes: payload });
    sid = sub.id;
    const other = await h.subscribe(alice.sk, await h.push.device("alice2"), {
      private_mutes: seal(alice.sk, [["p", friend.pk]]),
    });
    await h.restart({ privateMutes: false });
    await h.ready();
    expect(h.gateway.metadata().preferences.private_mutes).toBe(false);
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBe(payload);
    await mention(muted.sk, "while off");
    await waitFor(() => fromOf().includes(muted.pk), 8000, "delivered while off");
    // A string is refused while off; null still clears.
    const refused = await h.nip98(alice.sk, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 2,
      private_mutes: payload,
    });
    expect(refused.body).toMatchObject({ error: "preference" });
    // A re-create with a payload too: the token is not renewed.
    const recreated = await h.nip98(alice.sk, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      private_mutes: payload,
    });
    expect(recreated.body).toMatchObject({ error: "preference" });
    expect((await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`)).status).toBe(200);
    const clearedOff = await h.nip98(alice.sk, "PATCH", `/subscriptions/${other.id}`, {
      generation: 2,
      private_mutes: null,
    });
    expect(clearedOff.body).toMatchObject({ has_private_mutes: false });
    expect(h.gateway.store.getPrivateMutes(other.id)).toBeNull();

    await h.restart({ privateMutes: true });
    await h.ready();
    await mention(muted.sk, "on again");
    await mention(friend.sk, "marker");
    await waitFor(() => fromOf().includes(friend.pk), 8000, "marker delivered");
    expect(fromOf().filter((p) => p === muted.pk)).toHaveLength(1);

    const cleared = await h.nip98(alice.sk, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 2,
      private_mutes: null,
    });
    expect(cleared.body).toMatchObject({ has_private_mutes: false });
  });

  it("a gateway key change clears stored payloads at startup", async () => {
    await h.start({ privateMutes: true, dm: false });
    expect(h.gateway.store.getMeta(PRIVATE_MUTES_KEY)).toBe(GATEWAY_PUBKEY);
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice.sk, dev, {
      private_mutes: seal(alice.sk, [["p", muted.pk]]),
    });
    // Same key: kept.
    await h.restart({ privateMutes: true, dm: false });
    expect(h.gateway.store.getPrivateMutes(sub.id)).not.toBeNull();
    const rotated = generateSecretKey();
    await h.restart({ privateMutes: true, dm: false, secretKey: rotated });
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBeNull();
    expect(h.gateway.store.getMeta(PRIVATE_MUTES_KEY)).toBe(getPublicKey(rotated));
    expect(h.logs.some((l) => l.includes("private mutes cleared") && l.includes('"count":1'))).toBe(
      true,
    );
    const read = await h.nip98(alice.sk, "GET", `/subscriptions/${sub.id}`);
    expect(read.body).toMatchObject({ has_private_mutes: false });
  });

  it("decrypted lists leave memory on delete, expiry and an operator purge", async () => {
    await h.start({ privateMutes: true });
    const ids: string[] = [];
    let token = "";
    for (const name of ["a1", "a2", "a3"]) {
      const dev = await h.push.device(name);
      const s = await h.subscribe(alice.sk, dev, {
        private_mutes: seal(alice.sk, [["p", muted.pk]]),
      });
      ids.push(s.id);
      token ||= s.token;
    }
    const [s1, s2, s3] = ids as [string, string, string];
    const cache = h.gateway.privateMutes;
    for (const id of ids) {
      expect(cache.has(id, alice.pk, h.gateway.store.getPrivateMutes(id), muted.pk)).toBe(true);
    }
    expect(cache.size.entries).toBe(3);
    // Deleted through the API.
    expect((await h.bearer(token, "DELETE", `/subscriptions/${s1}`)).status).toBe(204);
    expect(cache.size.entries).toBe(2);
    // Expired (maintenance deletes it).
    h.gateway.store.updateSubscription(s2, { expires_at: h.gateway.now() - 1 });
    h.gateway.maintenance();
    expect(cache.size.entries).toBe(1);
    // Purged by the operator from another process, noticed by maintenance.
    runAdmin(["--db", h.dbPath, "clear-private-mutes"], { out: () => {}, err: () => {}, env: {} });
    expect(h.gateway.store.getPrivateMutes(s3)).toBeNull();
    h.gateway.maintenance();
    expect(cache.size.entries).toBe(0);
  });

  it("admin clear-private-mutes purges them", async () => {
    await h.start({ privateMutes: true });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice.sk, dev, {
      private_mutes: seal(alice.sk, [["p", muted.pk]]),
    });
    const out: string[] = [];
    const code = runAdmin(["--db", h.dbPath, "clear-private-mutes"], {
      out: (l) => out.push(l),
      err: () => {},
      env: {},
    });
    expect(code).toBe(0);
    expect(out).toEqual(['{"cleared":1}']);
    expect(h.gateway.store.getPrivateMutes(sub.id)).toBeNull();
  });
});
