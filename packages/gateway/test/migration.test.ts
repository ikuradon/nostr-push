/**
 * Upgrades from earlier database files. The previous schema is reproduced verbatim (the
 * stage 1 round 0 gateway) so the upgrade is tested on what was actually written.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION, Store } from "../src/db.ts";

const PREVIOUS_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  endpoint_rev INTEGER NOT NULL DEFAULT 1,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  vapid_key TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL,
  generation INTEGER NOT NULL,
  create_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  preferences TEXT NOT NULL,
  relays TEXT NOT NULL,
  private_mutes TEXT,
  token_hash TEXT NOT NULL,
  last_delivery_at INTEGER,
  expiring_sent INTEGER NOT NULL DEFAULT 0,
  activation_code TEXT,
  auth_failures INTEGER NOT NULL DEFAULT 0,
  last_test_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_pubkey_endpoint ON subscriptions(pubkey, endpoint);
CREATE TABLE IF NOT EXISTS lists (
  sub_id TEXT NOT NULL, kind INTEGER NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL,
  event TEXT NOT NULL, PRIMARY KEY (sub_id, kind)
);
CREATE TABLE IF NOT EXISTS suppress (
  sub_id TEXT NOT NULL, event_id TEXT NOT NULL, added_at INTEGER NOT NULL,
  PRIMARY KEY (sub_id, event_id)
);
CREATE TABLE IF NOT EXISTS seen (
  sub_id TEXT NOT NULL, event_id TEXT NOT NULL, seen_at INTEGER NOT NULL,
  PRIMARY KEY (sub_id, event_id)
);
CREATE INDEX IF NOT EXISTS seen_at ON seen(seen_at);
CREATE TABLE IF NOT EXISTS checkpoints (
  sub_id TEXT NOT NULL, relay TEXT NOT NULL, grp TEXT NOT NULL, checkpoint INTEGER NOT NULL,
  PRIMARY KEY (sub_id, relay, grp)
);
CREATE TABLE IF NOT EXISTS gaps (
  sub_id TEXT PRIMARY KEY, from_ts INTEGER NOT NULL, until_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sub_id TEXT NOT NULL,
  endpoint_rev INTEGER NOT NULL,
  payload TEXT,
  kind TEXT NOT NULL,
  category TEXT,
  ttl INTEGER NOT NULL,
  urgency TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  wake_retry INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_next ON queue(next_at);
CREATE TABLE IF NOT EXISTS storm (
  sub_id TEXT PRIMARY KEY, window_start INTEGER NOT NULL, sent INTEGER NOT NULL,
  suppressed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS nip98_seen (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
`;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "nostr-push-migrate-"));
  path = join(dir, "gateway.sqlite");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("schema migrations", () => {
  it("moves round 0 checkpoints to their connection role", () => {
    const old = new DatabaseSync(path);
    old.exec(PREVIOUS_SCHEMA);
    const ins = old.prepare(
      "INSERT INTO checkpoints (sub_id, relay, grp, checkpoint) VALUES (?, ?, ?, ?)",
    );
    ins.run("s1", "wss://relay.example.com/", "public", 1000);
    ins.run("s1", "wss://relay.example.com/", "dm", 2000);
    old
      .prepare(
        `INSERT INTO subscriptions (id, pubkey, endpoint, p256dh, auth, vapid_key, status,
           generation, created_at, expires_at, preferences, relays, token_hash)
         VALUES ('s1', 'pk', 'https://push.example.net/x', 'p', 'a', 'v', 'active', 1, 1, 2,
           '{}', '{}', 'h')`,
      )
      .run();
    old.close();

    const store = new Store(path);
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "public", "anon")).toBe(1000);
    // The round 0 DM row is not known to be authenticated coverage (schema 3).
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "dm", "priv")).toBeUndefined();
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "dm", "priv-u")).toBe(2000);
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "dm", "priv-b")).toBe(1);
    // Never seeded from the anonymous checkpoint (it could skip restricted events).
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "public", "priv")).toBeUndefined();
    store.advanceCheckpoint("s1", "wss://relay.example.com/", "public", "priv", 3000);
    expect(store.getCheckpoint("s1", "wss://relay.example.com/", "public", "priv")).toBe(3000);
    expect(
      (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SCHEMA_VERSION);
    store.close();

    // Opening again is a no-op.
    const again = new Store(path);
    expect(again.allCheckpoints()).toHaveLength(4);
    again.close();
  });

  it("moves schema 2 privileged checkpoints to unverified, with a conservative boundary", () => {
    const relay = "wss://relay.example.com/";
    const v2 = new Store(path);
    for (const id of ["s1", "s2"]) {
      v2.db
        .prepare(
          `INSERT INTO subscriptions (id, pubkey, endpoint, push_host, p256dh, auth, vapid_key,
             status, generation, created_at, expires_at, preferences, relays, token_hash)
           VALUES (?, 'pk', ?, 'push.example.net', 'p', 'a', 'v', 'active', 1, 100, 9999,
             '{}', '{}', 'h')`,
        )
        .run(id, `https://push.example.net/${id}`);
    }
    const ins = v2.db.prepare(
      "INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint) VALUES (?, ?, ?, ?, ?)",
    );
    // s1: a legacy row only. s2: also an older unverified row and a recorded boundary.
    ins.run("s1", relay, "public", "priv", 2000);
    ins.run("s1", relay, "public", "anon", 2100);
    ins.run("s2", relay, "dm", "priv", 3000);
    ins.run("s2", relay, "dm", "priv-u", 2500);
    ins.run("s2", relay, "dm", "priv-b", 400);
    // An unverified row newer than the legacy one is kept.
    ins.run("s2", relay, "public", "priv", 1500);
    ins.run("s2", relay, "public", "priv-u", 1800);
    v2.db.exec("PRAGMA user_version = 2");
    v2.close();

    const store = new Store(path);
    expect(store.getCheckpoint("s1", relay, "public", "priv")).toBeUndefined();
    expect(store.getCheckpoint("s1", relay, "public", "priv-u")).toBe(2000);
    expect(store.getCheckpoint("s1", relay, "public", "priv-b")).toBe(100);
    expect(store.getCheckpoint("s1", relay, "public", "anon")).toBe(2100);
    expect(store.getCheckpoint("s2", relay, "dm", "priv")).toBeUndefined();
    expect(store.getCheckpoint("s2", relay, "dm", "priv-u")).toBe(3000);
    expect(store.getCheckpoint("s2", relay, "dm", "priv-b")).toBe(400);
    expect(store.getCheckpoint("s2", relay, "public", "priv")).toBeUndefined();
    expect(store.getCheckpoint("s2", relay, "public", "priv-u")).toBe(1800);
    expect(store.getCheckpoint("s2", relay, "public", "priv-b")).toBe(100);
    expect(
      (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SCHEMA_VERSION);
    // Verified coverage written from now on is kept.
    store.advanceCheckpoint("s1", relay, "public", "priv", 4000);
    store.close();
    const again = new Store(path);
    expect(again.getCheckpoint("s1", relay, "public", "priv")).toBe(4000);
    again.close();
  });

  it("schema 3 preferences lose the legacy from none: its categories are left out", () => {
    const v3 = new Store(path);
    const ins = v3.db.prepare(
      `INSERT INTO subscriptions (id, pubkey, endpoint, push_host, p256dh, auth, vapid_key,
         status, generation, created_at, expires_at, preferences, relays, token_hash)
       VALUES (?, 'pk', ?, 'push.example.net', 'p', 'a', 'v', 'active', 3, 100, 9999, ?, '{}', 'h')`,
    );
    const prefs = (categories: string[], from: unknown) =>
      JSON.stringify({ categories, from, mutes: {}, public_mute_list: true });
    ins.run(
      "map",
      "https://push.example.net/1",
      prefs(["dm", "reply", "reaction"], {
        reaction: "none",
        reply: "follows",
        dm: "none",
      }),
    );
    ins.run("one", "https://push.example.net/2", prefs(["dm", "reply", "mention"], "none"));
    ins.run("plain", "https://push.example.net/3", prefs(["reply"], { reply: "follows" }));
    ins.run("odd", "https://push.example.net/4", "{}");
    v3.db.exec("PRAGMA user_version = 3");
    v3.close();

    const store = new Store(path);
    const got = (id: string) => store.getSubscription(id);
    expect(got("map")?.preferences).toEqual({
      categories: ["dm", "reply"],
      from: { reply: "follows" },
      mutes: {},
      public_mute_list: true,
    });
    expect(got("one")?.preferences).toMatchObject({ categories: ["dm"], from: "all" });
    expect(got("plain")?.preferences).toMatchObject({
      categories: ["reply"],
      from: { reply: "follows" },
    });
    expect(got("odd")?.preferences).toEqual({});
    // Same behaviour: the generation is not bumped.
    expect(got("map")?.generation).toBe(3);
    expect(
      (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SCHEMA_VERSION);
    store.close();
  });

  it("schema 4 storm counters keep their count and hold back no reply", () => {
    // A burst counted by the older gateway, its summary still queued.
    const v4 = new Store(path);
    const table = (name: string) =>
      PREVIOUS_SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([^;]+;`))?.[0] ?? "";
    v4.db.exec(`DROP TABLE storm; DROP TABLE queue; ${table("storm")} ${table("queue")}
      INSERT INTO storm VALUES ('s1', 1000, 3, 7);
      INSERT INTO queue (sub_id, endpoint_rev, payload, kind, category, ttl, urgency, deadline,
        next_at, created_at)
        VALUES ('s1', 1, NULL, 'coalesced', NULL, 86400, 'normal', 87460, 1060, 1010),
          ('s1', 1, '{"id":"x"}', 'event', 'reply', 86400, 'high', 87400, 1000, 1000);
      PRAGMA user_version = 4`);
    v4.close();

    const store = new Store(path);
    expect(store.getStorm("s1", "said")).toBeUndefined();
    expect(store.getStorm("s1", "tapped")).toEqual({ window_start: 1000, sent: 3, suppressed: 7 });
    const [event, wake] = store.dueQueue(2000, 10, []);
    expect(event).toMatchObject({ kind: "event", payload: '{"id":"x"}', storm_class: null });
    expect(store.buildCoalesced(wake?.id ?? 0, "s1", (n) => `${n} held back`)).toBe("7 held back");
    store.close();
    // Opening again is a no-op.
    const again = new Store(path);
    expect(again.queueDepth()).toBe(2);
    again.close();
  });

  it("schema 5 files get the tables for callbacks and keep their subscriptions", () => {
    const v5 = new Store(path);
    v5.db.exec(`
      INSERT INTO subscriptions (id, pubkey, endpoint, p256dh, auth, vapid_key, status, generation,
        created_at, expires_at, preferences, relays, token_hash)
        VALUES ('s1', 'pk', 'https://push.example.net/x', 'p', 'a', 'v', 'active', 4, 1, 2, '{}',
          '{"attached":true,"nip9a":[]}', 'h');
      ALTER TABLE subscriptions DROP COLUMN proven;
      DROP TABLE callbacks;
      PRAGMA user_version = 5`);
    v5.close();

    const store = new Store(path);
    expect(store.getSubscription("s1")).toMatchObject({
      generation: 4,
      relays: { nip9a: [] },
      proven: 0,
    });
    store.insertCallback("s1", "wss://relay.example.com/", "nonce", "hash");
    expect(store.findCallback("hash")).toMatchObject({ sub_id: "s1", verified_at: null });
    expect(
      (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SCHEMA_VERSION);
    store.close();
  });

  it("schema 8 files get the table for the people named for `post`", () => {
    const v8 = new Store(path);
    v8.db.exec(`
      INSERT INTO subscriptions (id, pubkey, endpoint, p256dh, auth, vapid_key, status, generation,
        created_at, expires_at, preferences, relays, token_hash)
        VALUES ('s1', 'pk', 'https://push.example.net/x', 'p', 'a', 'v', 'active', 4, 1, 2,
          '{"categories":["reply"]}', '{"attached":true,"nip9a":[]}', 'h');
      DROP TABLE authors;
      PRAGMA user_version = 8`);
    v8.close();

    const store = new Store(path);
    expect(store.getSubscription("s1")).toMatchObject({
      generation: 4,
      preferences: { categories: ["reply"] },
    });
    expect(store.getAuthors("s1")).toBeUndefined();
    store.setAuthors("s1", { authors: ["a", "b"], replies: false, reposts: true }, 10);
    // Sent again with one more, everybody keeps their time.
    store.setAuthors("s1", { authors: ["b", "c"], replies: true, reposts: true }, 20);
    expect(store.getAuthors("s1")).toEqual({ names: { b: 10, c: 20 }, replies: 20, reposts: 10 });
    store.deleteSubscription("s1");
    expect(store.countAuthors()).toBe(0);
    store.close();
  });

  it("fills push_host for subscriptions written before it existed", () => {
    const old = new DatabaseSync(path);
    old.exec(PREVIOUS_SCHEMA);
    old
      .prepare(
        `INSERT INTO subscriptions (id, pubkey, endpoint, p256dh, auth, vapid_key, status,
           generation, created_at, expires_at, preferences, relays, token_hash)
         VALUES ('s1', 'pk', 'https://Push.example.net:443?x=1', 'p', 'a', 'v', 'active', 1, 1, 2,
           '{}', '{}', 'h')`,
      )
      .run();
    old.close();
    const store = new Store(path);
    const row = store.db.prepare("SELECT push_host FROM subscriptions WHERE id = 's1'").get() as {
      push_host: string;
    };
    expect(row.push_host).toBe("push.example.net");
    store.close();
  });

  it("creates the current schema on a new file, writing checkpoints only for subscriptions", () => {
    const store = new Store(path);
    const relay = "wss://relay.example.com/";
    // No such subscription (deleted, say): nothing is recorded.
    store.advanceCheckpoint("s1", relay, "dm", "priv", 5);
    store.initCheckpoint("s1", relay, "dm", "priv-b", 5);
    expect(store.allCheckpoints()).toHaveLength(0);
    store.db
      .prepare(
        `INSERT INTO subscriptions (id, pubkey, endpoint, push_host, p256dh, auth, vapid_key,
           status, generation, created_at, expires_at, preferences, relays, token_hash)
         VALUES ('s1', 'pk', 'https://push.example.net/x', 'push.example.net', 'p', 'a', 'v',
           'active', 1, 1, 2, '{}', '{}', 'h')`,
      )
      .run();
    store.advanceCheckpoint("s1", relay, "dm", "priv", 5);
    expect(store.getCheckpoint("s1", relay, "dm", "priv")).toBe(5);
    // The baseline boundary is kept from the first write.
    store.initCheckpoint("s1", relay, "dm", "priv-b", 7);
    store.initCheckpoint("s1", relay, "dm", "priv-b", 9);
    expect(store.getCheckpoint("s1", relay, "dm", "priv-b")).toBe(7);
    store.close();
  });
});
