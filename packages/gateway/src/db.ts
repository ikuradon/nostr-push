/**
 * Durable state on SQLite (`node:sqlite`, synchronous): subscriptions, token hashes,
 * endpoint revisions, lists, checkpoints, seen ids, the push queue, storm counters, gaps,
 * NIP-9A callbacks and NIP-98 replay ids (GUIDE §1.4 rule 8).
 */
import { chmodSync, closeSync, openSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  dropLegacyOff,
  type NostrEvent,
  type Preferences,
  type Relays,
  type SubscriptionStatus,
} from "@nostr-push/protocol";

export interface SubscriptionRow {
  id: string;
  pubkey: string;
  endpoint: string;
  endpoint_rev: number;
  p256dh: string;
  auth: string;
  vapid_key: string;
  label: string | null;
  status: SubscriptionStatus;
  generation: number;
  create_id: string | null;
  created_at: number;
  expires_at: number;
  preferences: Preferences;
  relays: Relays;
  private_mutes: string | null;
  token_hash: string;
  last_delivery_at: number | null;
  expiring_sent: number;
  activation_code: string | null;
  auth_failures: number;
  last_test_at: number | null;
  /** 1 if a `bridge_proof` held for the endpoint: whoever answers there is a bridge. */
  proven: number;
}

/**
 * Whose burst a push counts in (GUIDE §1.8): what somebody `said` to the user, and what they
 * only `tapped` (reposts, reactions).
 */
export type StormClass = "said" | "tapped";

export interface StormRow {
  window_start: number;
  sent: number;
  suppressed: number;
}

export interface QueueRow {
  id: number;
  sub_id: string;
  endpoint_rev: number;
  /** Payload JSON, or `null` for a coalesced wake-only built at send time. */
  payload: string | null;
  kind: "event" | "control" | "coalesced";
  category: string | null;
  /** The class a coalesced wake sums up; `null` for every other push. */
  storm_class: StormClass | null;
  ttl: number;
  urgency: "very-low" | "low" | "normal" | "high";
  deadline: number;
  attempts: number;
  next_at: number;
  wake_retry: number;
  created_at: number;
}

/** A push that is due, with the host it goes to; for a subscription that is no more, neither. */
export type DueRow = QueueRow & { host: string; endpoint: string | null };

/** What was wrong with a relay's last call (NIP-WP `callback-degraded`). */
export type CallbackFault = "other_relay" | "no_event" | "invalid" | "not_addressed";

/** A NIP-9A callback: the address one relay calls for one subscription (`callbacks.ts`). */
export interface CallbackRow {
  /** SHA-256 of the secret in the address. */
  hash: string;
  sub_id: string;
  /** Normalised URL. */
  relay: string;
  /** Random; with the gateway's key it gives the secret. */
  nonce: string;
  /** When the relay first fetched the challenge. */
  verified_at: number | null;
  /** `null` once a call is in order again. */
  fault: CallbackFault | null;
  /** Of its subscription. */
  status: SubscriptionStatus;
  expires_at: number;
}

/** A body a relay posted to a callback, waiting to be worked off (`inbox.ts`). */
export interface CallbackBodyRow {
  id: number;
  sub_id: string;
  relay: string;
  body: string;
  received_at: number;
}

/** Whom a registration named for `post`, and since when: nothing older rings (GUIDE §1.16). */
export interface AuthorList {
  /** Pubkey to the time it came onto the list. */
  names: Record<string, number>;
  /** Since when their answers and reposts count too; `null`: not. */
  replies: number | null;
  reposts: number | null;
}

/** The remote signer of a person (NIP-46): what a personal gateway needs to ask it again after a start. */
export interface PairingRow {
  /** As whom it signs. */
  pubkey: string;
  /** The secret key the signer knows this gateway by, sealed with the gateway's own (`pairing.ts`). */
  client_key: string;
  /** The key the signer talks with, which may be another one than the person's. */
  signer: string;
  relays: string[];
  created_at: number;
}

export interface CheckpointRow {
  sub_id: string;
  relay: string;
  grp: string;
  /** Connection role that owns the checkpoint (see `ConnRole`). */
  conn: string;
  checkpoint: number;
}

/**
 * Durable checkpoint roles per (subscription, relay, group):
 * - `anon`: the anonymous REQ.
 * - `priv`: the privileged REQ, advanced only while authenticated (verified coverage).
 * - `priv-u`: the privileged REQ on a relay that never challenged (NIP-WP `unverified`);
 *   never used once the relay asks for AUTH.
 * - `priv-b`: when the first privileged REQ was sent (its baseline boundary); fixed. The
 *   authenticated replay of a REQ with no `priv` checkpoint catches up from here.
 *   At an outside relay `priv` is the REQ signed in as the registration's user (GUIDE §1.15), and
 *   `priv-b` since when it is read so. For their messages `priv-u` is how far the relay has shown them
 *   without that sign-in, also where it asks for one: no coverage, but what it shows so later is new.
 * - `anon-b`: since when the registration wants this outside relay (GUIDE §1.14); fixed. The first
 *   anonymous REQ there catches up from here, and none goes further back.
 */
export type ConnRole = "anon" | "anon-b" | "priv" | "priv-u" | "priv-b";

/** Bumped with every schema change; `#migrate` upgrades older files. */
export const SCHEMA_VERSION = 9;

/** How long a statement waits for a lock that another connection holds. */
const BUSY_MS = 5000;

const SCHEMA = `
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
  last_test_at INTEGER,
  push_host TEXT NOT NULL DEFAULT '',
  proven INTEGER NOT NULL DEFAULT 0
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
  sub_id TEXT NOT NULL, relay TEXT NOT NULL, grp TEXT NOT NULL, conn TEXT NOT NULL,
  checkpoint INTEGER NOT NULL,
  PRIMARY KEY (sub_id, relay, grp, conn)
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
  created_at INTEGER NOT NULL,
  storm_class TEXT
);
CREATE INDEX IF NOT EXISTS queue_next ON queue(next_at);
CREATE TABLE IF NOT EXISTS storm (
  sub_id TEXT NOT NULL, storm_class TEXT NOT NULL, window_start INTEGER NOT NULL,
  sent INTEGER NOT NULL, suppressed INTEGER NOT NULL,
  PRIMARY KEY (sub_id, storm_class)
);
CREATE TABLE IF NOT EXISTS nip98_seen (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS callbacks (
  hash TEXT PRIMARY KEY, sub_id TEXT NOT NULL, relay TEXT NOT NULL, nonce TEXT NOT NULL,
  verified_at INTEGER, fault TEXT,
  UNIQUE (sub_id, relay)
);
CREATE TABLE IF NOT EXISTS callback_bodies (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sub_id TEXT NOT NULL, relay TEXT NOT NULL,
  body TEXT NOT NULL, received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS callback_bodies_callback ON callback_bodies(sub_id, relay);
CREATE TABLE IF NOT EXISTS pairings (
  pubkey TEXT PRIMARY KEY, client_key TEXT NOT NULL, signer TEXT NOT NULL, relays TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sign_in_refusals (
  pubkey TEXT NOT NULL, relay TEXT NOT NULL, PRIMARY KEY (pubkey, relay)
);
CREATE TABLE IF NOT EXISTS setup_access (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS authors (
  sub_id TEXT PRIMARY KEY, names TEXT NOT NULL, replies INTEGER, reposts INTEGER
);
`;

type Row = Record<string, SQLInputValue>;

const toSub = (r: Row | undefined): SubscriptionRow | undefined =>
  r
    ? ({
        ...(r as unknown as SubscriptionRow),
        preferences: JSON.parse(r.preferences as string) as Preferences,
        relays: JSON.parse(r.relays as string) as Relays,
      } as SubscriptionRow)
    : undefined;

/**
 * The sender's per-host key for an endpoint: the WHATWG URL `host` (lower case, default port
 * dropped, no path, query or fragment). Stored in `subscriptions.push_host` whenever the
 * endpoint is written, so SQL never parses URLs.
 */
export const pushHostOf = (endpoint: string): string => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid";
  }
};

/** The files of a database, those that SQLite adds included. */
export const databaseFiles = (path: string): string[] =>
  path === ":memory:" ? [] : ["", "-wal", "-shm"].map((end) => `${path}${end}`);

/**
 * Before a database is opened that only its owner may read: SQLite gives a new file to everybody on the
 * machine, and the files it adds the rights of the first one.
 */
export const keepPrivate = (path: string): void => {
  for (const [i, file] of databaseFiles(path).entries()) {
    try {
      if (i === 0) {
        closeSync(openSync(file, "a", 0o600));
      }
      chmodSync(file, 0o600);
    } catch {
      // Not there, or a disk that knows no rights. If it cannot be written, SQLite says so.
    }
  }
};

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // busy_timeout first: another connection (the admin CLI, a backup) may hold a lock briefly.
    // secure_delete: the private events that relays post are gone once they are worked off, from
    // the file itself; `emptyLog` is for the log beside it.
    this.db.exec(
      `PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;`,
    );
    this.db.exec(SCHEMA);
    this.#migrate();
  }

  /**
   * Upgrades databases written by earlier versions (PRAGMA user_version):
   * 0 → 1: checkpoints gain `conn` (one per connection role). A stage 1 round 0 checkpoint
   * was kept per (sub, relay, group) and advanced by the anonymous REQ for `public` and the
   * privileged REQ for `dm`, so it moves to that role; privileged public REQs start without
   * one (baseline, reported as a gap), never from the anonymous one.
   * 1 → 2: subscriptions gain `push_host` (the sender's per-host key), filled from `endpoint`.
   * 2 → 3: every `priv` checkpoint written so far is ambiguous (round 0 DM rows, and rows an
   * earlier revision advanced on sockets that never challenged), so it becomes `priv-u`
   * (kept if newer). Each such REQ gets a conservative `priv-b`: its subscription's creation,
   * unless a boundary is already recorded. Once the relay challenges, the REQ then replays
   * from that boundary (clamped to the seen retention, reported as a `gap`), and gift wraps
   * it cannot date are reported as a DM `gap`.
   * 3 → 4: stored preferences lose the legacy `from` value `none` (category off): the
   * categories it names leave `categories` (`dropLegacyOff`), as a create or PATCH now stores
   * it. Same behaviour, so `generation` stays.
   * 4 → 5: storm counters, and the coalesced wakes that sum them up, gain `storm_class`. An
   * older counter mixed both classes; it becomes the `tapped` one, so that it is still told
   * with its count but holds back no reply.
   * 5 → 6: the tables for NIP-9A callbacks, which `SCHEMA` has made by then.
   * 6 → 7: subscriptions gain `proven`. Which of the older ones came with a proof nobody noted;
   * their bridges stand in `PUSH_ORIGINS`, and the sender asks there as well.
   * 7 → 8: the tables for remote signers and the setup page, which `SCHEMA` has made by then.
   * 8 → 9: the table of the people named for `post`, made by then too.
   */
  #migrate(): void {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    if (version >= SCHEMA_VERSION) {
      return;
    }
    this.tx(() => {
      const cols = this.db.prepare("PRAGMA table_info(checkpoints)").all() as { name: string }[];
      if (!cols.some((c) => c.name === "conn")) {
        this.db.exec(`
          ALTER TABLE checkpoints RENAME TO checkpoints_v0;
          CREATE TABLE checkpoints (
            sub_id TEXT NOT NULL, relay TEXT NOT NULL, grp TEXT NOT NULL, conn TEXT NOT NULL,
            checkpoint INTEGER NOT NULL,
            PRIMARY KEY (sub_id, relay, grp, conn)
          );
          INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint)
            SELECT sub_id, relay, grp, CASE grp WHEN 'dm' THEN 'priv' ELSE 'anon' END, checkpoint
            FROM checkpoints_v0;
          DROP TABLE checkpoints_v0;
        `);
      }
      const subCols = this.db.prepare("PRAGMA table_info(subscriptions)").all() as {
        name: string;
      }[];
      if (!subCols.some((c) => c.name === "push_host")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN push_host TEXT NOT NULL DEFAULT ''");
      }
      if (!subCols.some((c) => c.name === "proven")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN proven INTEGER NOT NULL DEFAULT 0");
      }
      const set = this.db.prepare("UPDATE subscriptions SET push_host = ? WHERE id = ?");
      for (const r of this.db.prepare("SELECT id, endpoint FROM subscriptions").all() as {
        id: string;
        endpoint: string;
      }[]) {
        set.run(pushHostOf(r.endpoint), r.id);
      }
      if (version < 3) {
        this.db.exec(`
          INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint)
            SELECT c.sub_id, c.relay, c.grp, 'priv-b', s.created_at
            FROM checkpoints c JOIN subscriptions s ON s.id = c.sub_id
            WHERE c.conn = 'priv'
            ON CONFLICT(sub_id, relay, grp, conn) DO NOTHING;
          INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint)
            SELECT sub_id, relay, grp, 'priv-u', checkpoint FROM checkpoints WHERE conn = 'priv'
            ON CONFLICT(sub_id, relay, grp, conn)
            DO UPDATE SET checkpoint = MAX(checkpoint, excluded.checkpoint);
          DELETE FROM checkpoints WHERE conn = 'priv';
        `);
      }
      if (version < 4) {
        const put = this.db.prepare("UPDATE subscriptions SET preferences = ? WHERE id = ?");
        for (const r of this.db.prepare("SELECT id, preferences FROM subscriptions").all() as {
          id: string;
          preferences: string;
        }[]) {
          const stored = JSON.parse(r.preferences) as Preferences;
          const prefs = dropLegacyOff(stored);
          if (prefs !== stored) {
            put.run(JSON.stringify(prefs), r.id);
          }
        }
      }
      const stormCols = this.db.prepare("PRAGMA table_info(storm)").all() as { name: string }[];
      if (!stormCols.some((c) => c.name === "storm_class")) {
        this.db.exec(`
          ALTER TABLE storm RENAME TO storm_v4;
          CREATE TABLE storm (
            sub_id TEXT NOT NULL, storm_class TEXT NOT NULL, window_start INTEGER NOT NULL,
            sent INTEGER NOT NULL, suppressed INTEGER NOT NULL,
            PRIMARY KEY (sub_id, storm_class)
          );
          INSERT INTO storm (sub_id, storm_class, window_start, sent, suppressed)
            SELECT sub_id, 'tapped', window_start, sent, suppressed FROM storm_v4;
          DROP TABLE storm_v4;
          ALTER TABLE queue ADD COLUMN storm_class TEXT;
          UPDATE queue SET storm_class = 'tapped' WHERE kind = 'coalesced';
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` in one transaction (durable when it returns). */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // --- subscriptions -------------------------------------------------------------------

  insertSubscription(s: SubscriptionRow): void {
    this.db
      .prepare(
        `INSERT INTO subscriptions (id, pubkey, endpoint, endpoint_rev, p256dh, auth, vapid_key, label,
         status, generation, create_id, created_at, expires_at, preferences, relays, private_mutes,
         token_hash, last_delivery_at, expiring_sent, activation_code, auth_failures, last_test_at,
         proven, push_host)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.id,
        s.pubkey,
        s.endpoint,
        s.endpoint_rev,
        s.p256dh,
        s.auth,
        s.vapid_key,
        s.label,
        s.status,
        s.generation,
        s.create_id,
        s.created_at,
        s.expires_at,
        JSON.stringify(s.preferences),
        JSON.stringify(s.relays),
        s.private_mutes,
        s.token_hash,
        s.last_delivery_at,
        s.expiring_sent,
        s.activation_code,
        s.auth_failures,
        s.last_test_at,
        s.proven,
        pushHostOf(s.endpoint),
      );
  }

  updateSubscription(id: string, fields: Partial<SubscriptionRow>): void {
    const entries: [string, unknown][] = Object.entries(fields).filter(
      ([k]) => k !== "id" && k !== "push_host",
    );
    if (entries.length === 0) {
      return;
    }
    if (typeof fields.endpoint === "string") {
      entries.push(["push_host", pushHostOf(fields.endpoint)]);
    }
    const sets = entries.map(([k]) => `${k} = ?`).join(", ");
    const values = entries.map(([k, v]) =>
      k === "preferences" || k === "relays" ? JSON.stringify(v) : (v as SQLInputValue),
    );
    this.db.prepare(`UPDATE subscriptions SET ${sets} WHERE id = ?`).run(...values, id);
  }

  /** Atomically increments and returns the consecutive key-failure count. */
  incrementAuthFailures(id: string): number {
    this.db
      .prepare("UPDATE subscriptions SET auth_failures = auth_failures + 1 WHERE id = ?")
      .run(id);
    const r = this.db.prepare("SELECT auth_failures FROM subscriptions WHERE id = ?").get(id) as
      | { auth_failures: number }
      | undefined;
    return r?.auth_failures ?? 0;
  }

  getSubscription(id: string): SubscriptionRow | undefined {
    return toSub(this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id) as Row);
  }

  findByEndpoint(pubkey: string, endpoint: string): SubscriptionRow | undefined {
    return toSub(
      this.db
        .prepare("SELECT * FROM subscriptions WHERE pubkey = ? AND endpoint = ?")
        .get(pubkey, endpoint) as Row,
    );
  }

  listByPubkey(pubkey: string): SubscriptionRow[] {
    return (
      this.db
        .prepare("SELECT * FROM subscriptions WHERE pubkey = ? ORDER BY created_at")
        .all(pubkey) as Row[]
    ).map((r) => toSub(r) as SubscriptionRow);
  }

  listSubscriptions(status?: SubscriptionStatus): SubscriptionRow[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM subscriptions WHERE status = ?").all(status)
        : this.db.prepare("SELECT * FROM subscriptions").all()
    ) as Row[];
    return rows.map((r) => toSub(r) as SubscriptionRow);
  }

  countCounted(pubkey: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE pubkey = ? AND status != 'gone'")
      .get(pubkey) as { n: number };
    return r.n;
  }

  /**
   * Stored subscriptions and their distinct pubkeys, every status included (a `gone` one can
   * be revived without a new row), for the gateway-wide caps.
   */
  totals(): { subscriptions: number; pubkeys: number } {
    return this.db
      .prepare(
        "SELECT COUNT(*) AS subscriptions, COUNT(DISTINCT pubkey) AS pubkeys FROM subscriptions",
      )
      .get() as { subscriptions: number; pubkeys: number };
  }

  /** Whether `pubkey` has any stored subscription (any status). */
  hasPubkey(pubkey: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM subscriptions WHERE pubkey = ? LIMIT 1").get(pubkey) !==
      undefined
    );
  }

  countByStatus(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db
      .prepare("SELECT status, COUNT(*) AS n FROM subscriptions GROUP BY status")
      .all() as { status: string; n: number }[]) {
      out[r.status] = r.n;
    }
    return out;
  }

  /**
   * Empties the log beside the database. It keeps every page as it was written, private events
   * and deleted registrations included, until it begins anew by itself: with one user after weeks.
   */
  emptyLog(): void {
    // Without waiting: whoever makes a backup may read for minutes, and nobody is held up for it.
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // The change itself is stored. The next clean-up empties the log.
    }
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
  }

  /** Removes everything held for a subscription. */
  deleteSubscription(id: string): void {
    this.tx(() => {
      for (const t of [
        "lists",
        "suppress",
        "seen",
        "checkpoints",
        "gaps",
        "queue",
        "storm",
        "callbacks",
        "callback_bodies",
        "authors",
      ]) {
        this.db.prepare(`DELETE FROM ${t} WHERE sub_id = ?`).run(id);
      }
      this.db.prepare("DELETE FROM subscriptions WHERE id = ?").run(id);
    });
    this.emptyLog();
  }

  // --- signers ---------------------------------------------------------------------------

  /** In place of the signer before, whose noes do not count for this one. */
  savePairing(p: PairingRow): void {
    this.tx(() => {
      this.#dropPairing(p.pubkey);
      this.db
        .prepare(
          "INSERT INTO pairings (pubkey, client_key, signer, relays, created_at) VALUES (?,?,?,?,?)",
        )
        .run(p.pubkey, p.client_key, p.signer, JSON.stringify(p.relays), p.created_at);
    });
    this.emptyLog();
  }

  getPairing(pubkey: string): PairingRow | undefined {
    const r = this.db.prepare("SELECT * FROM pairings WHERE pubkey = ?").get(pubkey) as
      | (Omit<PairingRow, "relays"> & { relays: string })
      | undefined;
    return r && { ...r, relays: JSON.parse(r.relays) as string[] };
  }

  /** Everybody a signer is kept for. */
  pairedPubkeys(): string[] {
    const rows = this.db.prepare("SELECT pubkey FROM pairings").all() as { pubkey: string }[];
    return rows.map((r) => r.pubkey);
  }

  /** The signer wants to be asked at other relays from now on. */
  setPairingRelays(pubkey: string, relays: readonly string[]): void {
    this.db
      .prepare("UPDATE pairings SET relays = ? WHERE pubkey = ?")
      .run(JSON.stringify(relays), pubkey);
  }

  deletePairing(pubkey: string): void {
    this.tx(() => this.#dropPairing(pubkey));
    this.emptyLog();
  }

  #dropPairing(pubkey: string): void {
    this.db.prepare("DELETE FROM pairings WHERE pubkey = ?").run(pubkey);
    this.db.prepare("DELETE FROM sign_in_refusals WHERE pubkey = ?").run(pubkey);
  }

  /** Whether the person said no to a sign-in at this relay when they were last asked. */
  signInRefused(pubkey: string, relay: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM sign_in_refusals WHERE pubkey = ? AND relay = ?")
        .get(pubkey, relay) !== undefined
    );
  }

  setSignInRefused(pubkey: string, relay: string, refused: boolean): void {
    this.db
      .prepare(
        refused
          ? "INSERT OR IGNORE INTO sign_in_refusals (pubkey, relay) VALUES (?, ?)"
          : "DELETE FROM sign_in_refusals WHERE pubkey = ? AND relay = ?",
      )
      .run(pubkey, relay);
  }

  // --- the setup page --------------------------------------------------------------------

  /** One code at a time. `until`: null for the first one, which holds until a signer is paired. */
  setSetupCode(hash: string, until: number | null): void {
    this.tx(() => {
      this.dropSetupCodes();
      this.db
        .prepare("INSERT INTO setup_access (hash, kind, expires_at) VALUES (?, 'code', ?)")
        .run(hash, until);
    });
  }

  /** Whether it is the code, which is used up unless it is the first one. */
  takeSetupCode(hash: string, now: number): boolean {
    const row = this.db
      .prepare("SELECT expires_at FROM setup_access WHERE hash = ? AND kind = 'code'")
      .get(hash) as { expires_at: number | null } | undefined;
    if (row && row.expires_at !== null) {
      this.dropSetupCodes();
    }
    return row !== undefined && (row.expires_at === null || row.expires_at > now);
  }

  /** `first`: only the one that a start has printed. */
  dropSetupCodes(first = false): void {
    this.db
      .prepare(
        `DELETE FROM setup_access WHERE kind = 'code'${first ? " AND expires_at IS NULL" : ""}`,
      )
      .run();
  }

  addSetupSession(hash: string, until: number): void {
    this.db
      .prepare("INSERT INTO setup_access (hash, kind, expires_at) VALUES (?, 'session', ?)")
      .run(hash, until);
  }

  hasSetupSession(hash: string, now: number): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM setup_access WHERE hash = ? AND kind = 'session' AND expires_at > ?",
        )
        .get(hash, now) !== undefined
    );
  }

  dropSetupSession(hash: string): void {
    this.db.prepare("DELETE FROM setup_access WHERE hash = ? AND kind = 'session'").run(hash);
  }

  pruneSetupAccess(now: number): void {
    this.db.prepare("DELETE FROM setup_access WHERE expires_at <= ?").run(now);
  }

  // --- private mutes ---------------------------------------------------------------------

  /** The stored NIP-44 payload (ciphertext only), read live: a PATCH changes it at once. */
  getPrivateMutes(subId: string): string | null {
    const r = this.db.prepare("SELECT private_mutes FROM subscriptions WHERE id = ?").get(subId) as
      | { private_mutes: string | null }
      | undefined;
    return r?.private_mutes ?? null;
  }

  /** Clears every stored payload; returns how many there were. */
  clearPrivateMutes(): number {
    return Number(
      this.db
        .prepare("UPDATE subscriptions SET private_mutes = NULL WHERE private_mutes IS NOT NULL")
        .run().changes,
    );
  }

  // --- lists ---------------------------------------------------------------------------

  /** Newest per kind (`created_at`, ties by lowest id); older events are ignored. */
  putList(subId: string, e: NostrEvent): boolean {
    const cur = this.db
      .prepare("SELECT id, created_at FROM lists WHERE sub_id = ? AND kind = ?")
      .get(subId, e.kind) as { id: string; created_at: number } | undefined;
    if (
      cur &&
      (cur.created_at > e.created_at || (cur.created_at === e.created_at && cur.id <= e.id))
    ) {
      return false;
    }
    this.db
      .prepare(
        "INSERT OR REPLACE INTO lists (sub_id, kind, id, created_at, event) VALUES (?,?,?,?,?)",
      )
      .run(subId, e.kind, e.id, e.created_at, JSON.stringify(e));
    return true;
  }

  getList(subId: string, kind: number): NostrEvent | undefined {
    const r = this.db
      .prepare("SELECT event FROM lists WHERE sub_id = ? AND kind = ?")
      .get(subId, kind) as { event: string } | undefined;
    return r ? (JSON.parse(r.event) as NostrEvent) : undefined;
  }

  listRefs(subId: string): { kind: number; id: string; created_at: number }[] {
    return this.db
      .prepare("SELECT kind, id, created_at FROM lists WHERE sub_id = ? ORDER BY kind")
      .all(subId) as { kind: number; id: string; created_at: number }[];
  }

  // --- authors -------------------------------------------------------------------------

  /** Whom a registration named for `post`. */
  getAuthors(subId: string): AuthorList | undefined {
    const r = this.db
      .prepare("SELECT names, replies, reposts FROM authors WHERE sub_id = ?")
      .get(subId) as (Omit<AuthorList, "names"> & { names: string }) | undefined;
    return r && { ...r, names: JSON.parse(r.names) as AuthorList["names"] };
  }

  /**
   * In place of the list before. Who was on it keeps their time, and so does what is asked for of
   * them: a client sends its list again now and then.
   */
  setAuthors(
    subId: string,
    list: { authors: readonly string[]; replies: boolean; reposts: boolean },
    now: number,
  ): void {
    const before = this.getAuthors(subId);
    const since = (on: boolean, was: number | null | undefined) => (on ? (was ?? now) : null);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO authors (sub_id, names, replies, reposts)
         SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)`,
      )
      .run(
        subId,
        JSON.stringify(
          Object.fromEntries(list.authors.map((pk) => [pk, before?.names[pk] ?? now])),
        ),
        since(list.replies, before?.replies),
        since(list.reposts, before?.reposts),
        subId,
      );
  }

  /** The list goes with its category, and with it how far relays were read for it. */
  deleteAuthors(subId: string): void {
    this.db.prepare("DELETE FROM authors WHERE sub_id = ?").run(subId);
    this.db.prepare("DELETE FROM checkpoints WHERE sub_id = ? AND grp = 'post'").run(subId);
  }

  clearAuthors(): number {
    return Number(this.db.prepare("DELETE FROM authors").run().changes);
  }

  /**
   * Names on the lists of all registrations together. Somebody on two lists counts twice: each once,
   * the number would tell whoever adds a name whether others have it (GUIDE §1.16).
   */
  countAuthors(): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM authors, json_each(authors.names)")
      .get() as { n: number };
    return r.n;
  }

  /**
   * Nobody is read at this relay for `post` any more, or at none. Read again one day, it begins anew:
   * what others posted in the weeks between is no news.
   */
  forgetPosts(relay?: string): void {
    this.db
      .prepare("DELETE FROM checkpoints WHERE grp = 'post' AND relay = COALESCE(?, relay)")
      .run(relay ?? null);
  }

  // --- suppress ------------------------------------------------------------------------

  addSuppressed(subId: string, ids: string[], now: number, max: number): void {
    this.tx(() => {
      for (const id of ids) {
        this.db
          .prepare("INSERT OR REPLACE INTO suppress (sub_id, event_id, added_at) VALUES (?,?,?)")
          .run(subId, id, now);
      }
      // Keep at most `max` newest entries per subscription.
      this.db
        .prepare(
          `DELETE FROM suppress WHERE sub_id = ? AND event_id NOT IN
           (SELECT event_id FROM suppress WHERE sub_id = ? ORDER BY added_at DESC LIMIT ?)`,
        )
        .run(subId, subId, max);
    });
  }

  isSuppressed(subId: string, eventId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM suppress WHERE sub_id = ? AND event_id = ?")
        .get(subId, eventId) !== undefined
    );
  }

  // --- seen / checkpoints / gaps -------------------------------------------------------

  isSeen(subId: string, eventId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM seen WHERE sub_id = ? AND event_id = ?")
        .get(subId, eventId) !== undefined
    );
  }

  /**
   * Records an evaluated id. Nothing is written for a subscription that no longer exists: a
   * commit that waited (on the read policy, say) must not restore state a deletion removed.
   */
  markSeen(subId: string, eventId: string, now: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO seen (sub_id, event_id, seen_at)
         SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)`,
      )
      .run(subId, eventId, now, subId);
  }

  pruneSeen(before: number): void {
    this.db.prepare("DELETE FROM seen WHERE seen_at < ?").run(before);
  }

  /** Checkpoint of one REQ: (subscription, relay, filter group, connection role). */
  getCheckpoint(subId: string, relay: string, grp: string, conn: ConnRole): number | undefined {
    const r = this.db
      .prepare(
        "SELECT checkpoint FROM checkpoints WHERE sub_id = ? AND relay = ? AND grp = ? AND conn = ?",
      )
      .get(subId, relay, grp, conn) as { checkpoint: number } | undefined;
    return r?.checkpoint;
  }

  /**
   * Advances (never moves back) a checkpoint. Nothing is written for a subscription that no
   * longer exists (a deletion removes every checkpoint for good).
   */
  advanceCheckpoint(subId: string, relay: string, grp: string, conn: ConnRole, ts: number): void {
    this.#advance([{ subId, grp, conn, ts }], relay);
  }

  /** The same for many at one relay, in one transaction. */
  advanceCheckpoints(
    relay: string,
    rows: readonly { subId: string; grp: string; conn: ConnRole; ts: number }[],
  ): void {
    if (rows.length > 0) {
      this.tx(() => this.#advance(rows, relay));
    }
  }

  #advance(
    rows: readonly { subId: string; grp: string; conn: ConnRole; ts: number }[],
    relay: string,
  ): void {
    const put = this.db.prepare(
      `INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint)
       SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)
       ON CONFLICT(sub_id, relay, grp, conn)
       DO UPDATE SET checkpoint = MAX(checkpoint, excluded.checkpoint)`,
    );
    for (const { subId, grp, conn, ts } of rows) {
      put.run(subId, relay, grp, conn, ts, subId);
    }
  }

  /** Records a checkpoint only if none exists (the first baseline boundary); same guard. */
  initCheckpoint(subId: string, relay: string, grp: string, conn: ConnRole, ts: number): void {
    this.db
      .prepare(
        `INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint)
         SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)
         ON CONFLICT(sub_id, relay, grp, conn) DO NOTHING`,
      )
      .run(subId, relay, grp, conn, ts, subId);
  }

  /** Forgets how far a subscription was read on all but these relays. */
  keepCheckpoints(subId: string, relays: readonly string[]): void {
    this.db
      .prepare(
        "DELETE FROM checkpoints WHERE sub_id = ? AND relay NOT IN (SELECT value FROM json_each(?))",
      )
      .run(subId, JSON.stringify(relays));
  }

  /** Forgets how far a relay was read for a group, anonymously or signed in. */
  dropCheckpoints(subId: string, relay: string, grp: string, side: "anon" | "priv"): void {
    const roles = side === "anon" ? ["anon", "anon-b"] : ["priv", "priv-u", "priv-b"];
    this.db
      .prepare(
        "DELETE FROM checkpoints WHERE sub_id = ? AND relay = ? AND grp = ? AND conn IN (SELECT value FROM json_each(?))",
      )
      .run(subId, relay, grp, JSON.stringify(roles));
  }

  /**
   * Forgets until when somebody's registrations were read signed in as them, whatever their state. How far
   * messages were shown without that stays, for the anonymous question. An attached relay is none of
   * theirs: the gateway signs in there itself.
   */
  dropSignedIn(pubkey: string, attached: readonly string[]): void {
    const theirs = `relay NOT IN (SELECT value FROM json_each(?))
      AND sub_id IN (SELECT id FROM subscriptions WHERE pubkey = ?)`;
    const which = [JSON.stringify(attached), pubkey];
    this.db
      .prepare(
        `UPDATE OR IGNORE checkpoints SET conn = 'anon'
         WHERE conn = 'priv-u' AND grp = 'dm' AND ${theirs}`,
      )
      .run(...which);
    this.db
      .prepare(`DELETE FROM checkpoints WHERE conn IN ('priv', 'priv-u', 'priv-b') AND ${theirs}`)
      .run(...which);
  }

  /** Relays that have answered a question for a registration's posts or messages. */
  answeredRelays(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT relay FROM checkpoints WHERE conn IN ('anon', 'priv', 'priv-u')")
      .all() as { relay: string }[];
    return rows.map((r) => r.relay);
  }

  /** Relays that were read signed in for posts. */
  signedInRelays(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT relay FROM checkpoints WHERE conn = 'priv-b' AND grp = 'public'")
      .all() as { relay: string }[];
    return rows.map((r) => r.relay);
  }

  allCheckpoints(): CheckpointRow[] {
    return this.db.prepare("SELECT * FROM checkpoints").all() as unknown as CheckpointRow[];
  }

  /** Records the latest uncovered window; same guard as `markSeen`. */
  setGap(subId: string, from: number, until: number): void {
    this.db
      .prepare(
        `INSERT INTO gaps (sub_id, from_ts, until_ts)
         SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)
         ON CONFLICT(sub_id) DO UPDATE SET from_ts = excluded.from_ts, until_ts = excluded.until_ts`,
      )
      .run(subId, from, until, subId);
  }

  getGap(subId: string): { from: number; until: number } | null {
    const r = this.db.prepare("SELECT from_ts, until_ts FROM gaps WHERE sub_id = ?").get(subId) as
      | { from_ts: number; until_ts: number }
      | undefined;
    return r ? { from: r.from_ts, until: r.until_ts } : null;
  }

  clearGap(subId: string): void {
    this.db.prepare("DELETE FROM gaps WHERE sub_id = ?").run(subId);
  }

  // --- queue ---------------------------------------------------------------------------

  enqueue(
    q: Omit<QueueRow, "id" | "attempts" | "wake_retry" | "storm_class"> & {
      storm_class?: StormClass;
    },
  ): number {
    const r = this.db
      .prepare(
        `INSERT INTO queue (sub_id, endpoint_rev, payload, kind, category, ttl, urgency, deadline,
         next_at, created_at, storm_class) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        q.sub_id,
        q.endpoint_rev,
        q.payload,
        q.kind,
        q.category,
        q.ttl,
        q.urgency,
        q.deadline,
        q.next_at,
        q.created_at,
        q.storm_class ?? null,
      );
    return Number(r.lastInsertRowid);
  }

  dueQueue(now: number, limit: number, exclude: number[]): QueueRow[] {
    const rows = this.db
      .prepare("SELECT * FROM queue WHERE next_at <= ? ORDER BY next_at, id LIMIT ?")
      .all(now, limit + exclude.length) as unknown as QueueRow[];
    return rows.filter((r) => !exclude.includes(r.id)).slice(0, limit);
  }

  /**
   * Due rows for the sender, fair across push hosts: at most `perHost` rows per host (in
   * due order), interleaved host by host, skipping rows in flight and hosts already at their
   * cap. One host's backlog therefore never hides another host's due rows. `take` has the last
   * word on each, so that what it leaves out does not use up `limit`.
   */
  dueQueueFair(
    now: number,
    limit: number,
    perHost: number,
    exclude: number[],
    saturatedHosts: string[],
    take: (row: DueRow) => boolean = () => true,
  ): DueRow[] {
    const due: DueRow[] = [];
    const offered = this.db
      .prepare(
        `WITH due AS (
           SELECT q.*, COALESCE(s.push_host, '') AS host, s.endpoint AS endpoint
           FROM queue q LEFT JOIN subscriptions s ON s.id = q.sub_id
           WHERE q.next_at <= ? AND q.id NOT IN (SELECT value FROM json_each(?))
         ), ranked AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY host ORDER BY next_at, id) AS rn FROM due
           WHERE host NOT IN (SELECT value FROM json_each(?))
         )
         SELECT * FROM ranked WHERE rn <= ? ORDER BY rn, next_at, id`,
      )
      .iterate(now, JSON.stringify(exclude), JSON.stringify(saturatedHosts), perHost);
    for (const { rn: _rn, ...rest } of offered) {
      if (due.length >= limit) {
        break;
      }
      const row = rest as unknown as DueRow;
      if (take(row)) {
        due.push(row);
      }
    }
    return due;
  }

  updateQueue(id: number, fields: Partial<QueueRow>): void {
    const entries = Object.entries(fields).filter(([k]) => k !== "id");
    const sets = entries.map(([k]) => `${k} = ?`).join(", ");
    this.db
      .prepare(`UPDATE queue SET ${sets} WHERE id = ?`)
      .run(...entries.map(([, v]) => v as SQLInputValue), id);
  }

  deleteQueue(id: number): void {
    this.db.prepare("DELETE FROM queue WHERE id = ?").run(id);
  }

  queueDepth(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM queue").get() as { n: number }).n;
  }

  /** An unbuilt coalesced wake of the class is queued (its count still accumulates in `storm`). */
  hasCoalesced(subId: string, cls: StormClass): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM queue WHERE sub_id = ? AND kind = 'coalesced' AND payload IS NULL
           AND storm_class = ?`,
        )
        .get(subId, cls) !== undefined
    );
  }

  /**
   * Moves the suppressed count of the wake's class into the queued wake atomically: the row
   * keeps its payload (with `count`) through retries and restarts; later suppressions start a
   * new row.
   * Returns the payload, or `undefined` if there was nothing to send (row deleted).
   */
  buildCoalesced(
    queueId: number,
    subId: string,
    build: (count: number) => string,
  ): string | undefined {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT payload, storm_class FROM queue WHERE id = ?")
        .get(queueId) as { payload: string | null; storm_class: StormClass } | undefined;
      if (!row) {
        return undefined;
      }
      if (row.payload !== null) {
        return row.payload;
      }
      const storm = this.getStorm(subId, row.storm_class);
      if (!storm || storm.suppressed === 0) {
        this.deleteQueue(queueId);
        return undefined;
      }
      const payload = build(storm.suppressed);
      this.db.prepare("UPDATE queue SET payload = ? WHERE id = ?").run(payload, queueId);
      this.putStorm(subId, row.storm_class, { ...storm, suppressed: 0 });
      return payload;
    });
  }

  // --- storm ---------------------------------------------------------------------------

  getStorm(subId: string, cls: StormClass): StormRow | undefined {
    return this.db
      .prepare(
        "SELECT window_start, sent, suppressed FROM storm WHERE sub_id = ? AND storm_class = ?",
      )
      .get(subId, cls) as StormRow | undefined;
  }

  putStorm(subId: string, cls: StormClass, s: StormRow): void {
    this.db
      .prepare(
        `INSERT INTO storm (sub_id, storm_class, window_start, sent, suppressed)
         VALUES (?,?,?,?,?)
         ON CONFLICT(sub_id, storm_class) DO UPDATE SET window_start = excluded.window_start,
         sent = excluded.sent, suppressed = excluded.suppressed`,
      )
      .run(subId, cls, s.window_start, s.sent, s.suppressed);
  }

  // --- NIP-9A callbacks ----------------------------------------------------------------

  findCallback(hash: string): CallbackRow | undefined {
    return this.db
      .prepare(
        `SELECT c.*, s.status, s.expires_at
         FROM callbacks c JOIN subscriptions s ON s.id = c.sub_id WHERE c.hash = ?`,
      )
      .get(hash) as CallbackRow | undefined;
  }

  /** The callbacks of a subscription, or all. */
  listCallbacks(subId?: string): CallbackRow[] {
    return this.db
      .prepare(
        `SELECT c.*, s.status, s.expires_at
         FROM callbacks c JOIN subscriptions s ON s.id = c.sub_id
         WHERE c.sub_id = COALESCE(?, c.sub_id) ORDER BY c.relay`,
      )
      .all(subId ?? null) as unknown as CallbackRow[];
  }

  insertCallback(subId: string, relay: string, nonce: string, hash: string): void {
    this.db
      .prepare("INSERT INTO callbacks (hash, sub_id, relay, nonce) VALUES (?,?,?,?)")
      .run(hash, subId, relay, nonce);
  }

  /** Takes a callback back, with what its relay posted and still waits. */
  deleteCallback(subId: string, relay: string): void {
    for (const t of ["callbacks", "callback_bodies"]) {
      this.db.prepare(`DELETE FROM ${t} WHERE sub_id = ? AND relay = ?`).run(subId, relay);
    }
  }

  /** A new address for a callback, which its relay has yet to ask for a challenge. */
  renewCallback(subId: string, relay: string, hash: string): void {
    this.db
      .prepare(
        `UPDATE callbacks SET hash = ?, verified_at = NULL, fault = NULL
         WHERE sub_id = ? AND relay = ?`,
      )
      .run(hash, subId, relay);
  }

  setCallbackFault(subId: string, relay: string, fault: CallbackFault | null): void {
    this.db
      .prepare("UPDATE callbacks SET fault = ? WHERE sub_id = ? AND relay = ? AND fault IS NOT ?")
      .run(fault, subId, relay, fault);
  }

  verifyCallback(hash: string, now: number): void {
    this.db.prepare("UPDATE callbacks SET verified_at = ? WHERE hash = ?").run(now, hash);
  }

  /** Durable when it returns. */
  addCallbackBody(subId: string, relay: string, body: string, now: number): void {
    this.db
      .prepare("INSERT INTO callback_bodies (sub_id, relay, body, received_at) VALUES (?,?,?,?)")
      .run(subId, relay, body, now);
  }

  /** The oldest body of a callback after `id`. */
  nextCallbackBody(subId: string, relay: string, id: number): CallbackBodyRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM callback_bodies WHERE sub_id = ? AND relay = ? AND id > ?
         ORDER BY id LIMIT 1`,
      )
      .get(subId, relay, id) as CallbackBodyRow | undefined;
  }

  deleteCallbackBody(id: number): void {
    this.db.prepare("DELETE FROM callback_bodies WHERE id = ?").run(id);
  }

  /** Whether a body still waits: it goes with its relay and with its subscription. */
  hasCallbackBody(id: number): boolean {
    return this.db.prepare("SELECT 1 FROM callback_bodies WHERE id = ?").get(id) !== undefined;
  }

  /** The bodies that wait, by callback. */
  waitingCallbackBodies(): { sub_id: string; relay: string; count: number }[] {
    return this.db
      .prepare(
        "SELECT sub_id, relay, COUNT(*) AS count FROM callback_bodies GROUP BY sub_id, relay",
      )
      .all() as { sub_id: string; relay: string; count: number }[];
  }

  /** The room that waiting bodies take for a subscription, `each` more for every one of them. */
  callbackBytes(subId: string, each: number): number {
    const r = this.db
      .prepare("SELECT SUM(octet_length(body) + ?) AS bytes FROM callback_bodies WHERE sub_id = ?")
      .get(each, subId) as { bytes: number | null };
    return r.bytes ?? 0;
  }

  /** Every subscription that relays call missed what came between `from` and `until`. */
  setCallbackGaps(from: number, until: number): void {
    this.db
      .prepare(
        `INSERT INTO gaps (sub_id, from_ts, until_ts)
         SELECT DISTINCT sub_id, ?, ? FROM callbacks WHERE true
         ON CONFLICT(sub_id) DO UPDATE SET from_ts = excluded.from_ts, until_ts = excluded.until_ts`,
      )
      .run(from, until);
  }

  /**
   * A relay called at `now`, and nobody is told if the subscription is `gone`. The window it has
   * missed began with the first such call since the last push that arrived.
   */
  missedWhileGone(subId: string, now: number): void {
    const sub = this.getSubscription(subId);
    if (sub?.status === "gone") {
      const gap = this.getGap(subId);
      const told = sub.last_delivery_at ?? sub.created_at;
      this.setGap(subId, gap && gap.until > told ? gap.from : now, now);
    }
  }

  /**
   * Drops the bodies received before `before`, and says so: they were accepted and never told,
   * which is a `gap`. Returns how many.
   */
  dropCallbackBodies(before: number, now: number): number {
    const old = this.db
      .prepare(
        `SELECT sub_id, MIN(received_at) AS since, COUNT(*) AS n FROM callback_bodies
         WHERE received_at < ? GROUP BY sub_id`,
      )
      .all(before) as { sub_id: string; since: number; n: number }[];
    if (old.length > 0) {
      this.tx(() => {
        for (const r of old) {
          this.setGap(r.sub_id, r.since, now);
        }
        this.db.prepare("DELETE FROM callback_bodies WHERE received_at < ?").run(before);
      });
    }
    return old.reduce((n, r) => n + r.n, 0);
  }

  // --- NIP-98 replay -------------------------------------------------------------------

  /** True if the id was used; records it otherwise. */
  checkAndRememberNip98(id: string, expiresAt: number): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO nip98_seen (id, expires_at) VALUES (?, ?)")
      .run(id, expiresAt);
    return r.changes === 0;
  }

  pruneNip98(now: number): void {
    this.db.prepare("DELETE FROM nip98_seen WHERE expires_at < ?").run(now);
  }

  getMeta(k: string): string | undefined {
    return (this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)
      ?.v;
  }

  setMeta(k: string, v: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(k, v);
  }
}
