/** Handle registry on SQLite. A handle maps to a device token and is bound to one VAPID key. */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type ApnsEnvironment = "production" | "sandbox";

export interface HandleRow {
  handle: string;
  environment: ApnsEnvironment;
  device_token: string;
  /** Incremented on every device token change; a vendor `410` counts only for the current one. */
  token_rev: number;
  /** Set when APNs reported the current token unregistered; cleared by a token update. */
  token_invalid: number;
  vapid_key: string;
  secret_hash: string;
  revoked: number;
  created_at: number;
  /** 1 once the app proved it receives pushes on `device_token` (device-possession check). */
  verified: number;
  /** A new device token waiting for its possession check; the current mapping stays. */
  pending_token: string | null;
  /** SHA-256 of the outstanding challenge code, its expiry and failed attempts. */
  challenge_hash: string | null;
  challenge_expires: number;
  challenge_attempts: number;
}

/** Bumped with every schema change; `#migrate` upgrades older files. */
export const SCHEMA_VERSION = 1;

export const hashSecret = (s: string): string => createHash("sha256").update(s).digest("hex");

export class HandleStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS handles (
        handle TEXT PRIMARY KEY,
        environment TEXT NOT NULL,
        device_token TEXT NOT NULL,
        token_rev INTEGER NOT NULL DEFAULT 0,
        token_invalid INTEGER NOT NULL DEFAULT 0,
        vapid_key TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        pending_token TEXT,
        challenge_hash TEXT,
        challenge_expires INTEGER NOT NULL DEFAULT 0,
        challenge_attempts INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.#migrate();
  }

  /**
   * Upgrades files from earlier versions (PRAGMA user_version). 0 → 1 adds the
   * device-possession columns. Handles issued before the check existed are kept verified
   * (grandfathered): marking them unverified would answer `404` to their gateways, which
   * then mark every subscription on them `gone`. Their next token change is challenged.
   */
  #migrate(): void {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    if (version >= SCHEMA_VERSION) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cols = new Set(
        (this.db.prepare("PRAGMA table_info(handles)").all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      const add: [string, string][] = [
        ["verified", "INTEGER NOT NULL DEFAULT 0"],
        ["pending_token", "TEXT"],
        ["challenge_hash", "TEXT"],
        ["challenge_expires", "INTEGER NOT NULL DEFAULT 0"],
        ["challenge_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ];
      const legacy = !cols.has("verified");
      for (const [name, type] of add) {
        if (!cols.has(name)) {
          this.db.exec(`ALTER TABLE handles ADD COLUMN ${name} ${type}`);
        }
      }
      if (legacy) {
        this.db.exec("UPDATE handles SET verified = 1");
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  insert(row: HandleRow): void {
    this.db
      .prepare(
        `INSERT INTO handles (handle, environment, device_token, token_rev, token_invalid,
           vapid_key, secret_hash, revoked, created_at, verified, pending_token, challenge_hash,
           challenge_expires, challenge_attempts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.handle,
        row.environment,
        row.device_token,
        row.token_rev,
        row.token_invalid,
        row.vapid_key,
        row.secret_hash,
        row.revoked,
        row.created_at,
        row.verified,
        row.pending_token,
        row.challenge_hash,
        row.challenge_expires,
        row.challenge_attempts,
      );
  }

  get(handle: string): HandleRow | undefined {
    return this.db.prepare("SELECT * FROM handles WHERE handle = ?").get(handle) as
      | HandleRow
      | undefined;
  }

  /** Replaces the device token and keeps the handle. */
  updateToken(handle: string, deviceToken: string): void {
    this.db
      .prepare(
        `UPDATE handles SET device_token = ?, token_rev = token_rev + 1, token_invalid = 0
         WHERE handle = ?`,
      )
      .run(deviceToken, handle);
  }

  /** Starts a possession check (for the current token, or for `pendingToken`). */
  setChallenge(handle: string, pendingToken: string | null, hash: string, expires: number): void {
    this.db
      .prepare(
        `UPDATE handles SET pending_token = ?, challenge_hash = ?, challenge_expires = ?,
           challenge_attempts = 0 WHERE handle = ?`,
      )
      .run(pendingToken, hash, expires, handle);
  }

  /** Counts a wrong code; the challenge is dropped after `max` failures. */
  failChallenge(handle: string, max: number): void {
    this.db
      .prepare(
        `UPDATE handles SET challenge_attempts = challenge_attempts + 1,
           challenge_hash = CASE WHEN challenge_attempts + 1 >= ? THEN NULL ELSE challenge_hash END
         WHERE handle = ?`,
      )
      .run(max, handle);
  }

  /**
   * The check passed: the handle is verified and a pending token (if any) becomes the
   * mapping, which clears the invalid-token flag.
   */
  completeChallenge(handle: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.get(handle);
      if (row?.pending_token) {
        this.updateToken(handle, row.pending_token);
      }
      this.db
        .prepare(
          `UPDATE handles SET verified = 1, pending_token = NULL, challenge_hash = NULL,
             challenge_expires = 0, challenge_attempts = 0 WHERE handle = ?`,
        )
        .run(handle);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  delete(handle: string): void {
    this.db.prepare("DELETE FROM handles WHERE handle = ?").run(handle);
  }

  /** Marks the token invalid only if it is still revision `rev`. Returns whether it was. */
  invalidateToken(handle: string, rev: number): boolean {
    const r = this.db
      .prepare("UPDATE handles SET token_invalid = 1 WHERE handle = ? AND token_rev = ?")
      .run(handle, rev);
    return Number(r.changes) > 0;
  }

  revoke(handle: string): void {
    this.db.prepare("UPDATE handles SET revoked = 1 WHERE handle = ?").run(handle);
  }

  close(): void {
    this.db.close();
  }
}
