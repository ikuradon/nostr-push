/**
 * Handle registry on SQLite. A handle maps to a device token and is bound to one VAPID key. The
 * handle is stored hashed; the device token has to be readable, because Apple is given it. No
 * push is ever stored.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { unixNow } from "@nostr-push/protocol";

export type ApnsEnvironment = "production" | "sandbox";

export interface HandleRow {
  /** As the caller named it. */
  handle: string;
  environment: ApnsEnvironment;
  /** The confirmed device token: empty before the first confirmation and once the handle is over. */
  device_token: string;
  /** Incremented with every confirmed device token; a vendor `410` counts only for the current one. */
  token_rev: number;
  /** When the app last gave this device token. */
  token_at: number;
  vapid_key: string;
  secret_hash: string;
  created_at: number;
  /** The last push Apple took or word from the app, to the day. */
  used_at: number;
  /** 1 once the app proved it receives pushes on its device token (device-possession check). */
  verified: number;
  /** Since when the gateway gets `410`: revoked, phone gone, or not used any more. */
  over_at: number | null;
  /** 1 if the app gave the handle up: a new device token does not bring it back. */
  revoked: number;
  /** A device token waiting for its possession check; the current mapping stays. */
  pending_token: string | null;
  /** SHA-256 of the outstanding challenge code, its expiry and failed attempts. */
  challenge_hash: string | null;
  challenge_expires: number;
  challenge_attempts: number;
}

const DAY = 86400;
/** An unconfirmed handle goes after this time. */
export const UNCONFIRMED_SECONDS = 3600;
/** One nobody used for this time is over. */
export const UNUSED_SECONDS = 90 * DAY;
/** One that is over answers `410` for this time, the usual length of a lease, and goes. */
export const OVER_SECONDS = 30 * DAY;

/** Bumped with every schema change; `#open` upgrades older files. */
export const SCHEMA_VERSION = 2;

export const hashSecret = (s: string): string => createHash("sha256").update(s).digest("hex");

const TABLE = `
  CREATE TABLE IF NOT EXISTS handles (
    handle_hash TEXT PRIMARY KEY,
    environment TEXT NOT NULL,
    device_token TEXT NOT NULL DEFAULT '',
    token_rev INTEGER NOT NULL DEFAULT 0,
    token_at INTEGER NOT NULL DEFAULT 0,
    vapid_key TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    over_at INTEGER,
    revoked INTEGER NOT NULL DEFAULT 0,
    pending_token TEXT,
    challenge_hash TEXT,
    challenge_expires INTEGER NOT NULL DEFAULT 0,
    challenge_attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS handles_by_token ON handles (device_token);
`;

const BUSY_MS = 5000;

/** What a handle that is over still needs is its gateway key: nothing that leads to a phone. */
const OVER = `device_token = '', pending_token = NULL, challenge_hash = NULL,
  challenge_expires = 0, challenge_attempts = 0`;

export class HandleStore {
  readonly db: DatabaseSync;

  constructor(path: string, now: number = unixNow()) {
    this.db = new DatabaseSync(path);
    // secure_delete: a device token that was removed is not left in the file; for the write-ahead
    // log beside it see `#emptyLog`.
    this.db.exec(
      `PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;`,
    );
    this.#tx(() => this.#open(now));
  }

  #tx(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * The log keeps what was written, also what is gone from the table, until enough came after it for
   * it to begin anew: hours or weeks, where little happens. While somebody else reads the database,
   * a backup for one, it cannot be emptied. Nobody waits for that; the next clean-up tries again.
   */
  #emptyLog(): void {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // The change itself is stored. A disk that cannot be written shows in `writable`.
    }
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
  }

  /**
   * Creates the table, or upgrades one from an earlier version (`PRAGMA user_version`). 1 → 2
   * hashes the handles, adds the times, and leaves out what is not confirmed.
   */
  #open(now: number): void {
    const { user_version: version } = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (version > SCHEMA_VERSION) {
      throw new Error(`the database is from a newer bridge (schema ${version})`);
    }
    if (version === 1) {
      this.db.function("sha256", { deterministic: true }, (s) => hashSecret(String(s)));
      this.db.exec(`ALTER TABLE handles RENAME TO handles_1; ${TABLE}`);
      this.db
        .prepare(
          `INSERT INTO handles (handle_hash, environment, device_token, token_rev, token_at,
             vapid_key, secret_hash, created_at, used_at, verified, over_at, revoked)
           SELECT sha256(handle), environment, IIF(revoked OR token_invalid, '', device_token),
             token_rev, created_at, vapid_key, secret_hash, created_at, :now, 1,
             IIF(revoked OR token_invalid, :now, NULL), revoked
           FROM handles_1 WHERE verified = 1`,
        )
        .run({ now });
      this.db.exec("DROP TABLE handles_1");
    } else {
      this.db.exec(TABLE);
    }
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** A new handle, unconfirmed. */
  insert(row: {
    handle: string;
    environment: ApnsEnvironment;
    vapidKey: string;
    secretHash: string;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO handles (handle_hash, environment, vapid_key, secret_hash, created_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(hashSecret(row.handle), row.environment, row.vapidKey, row.secretHash, row.now, row.now);
  }

  get(handle: string): HandleRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM handles WHERE handle_hash = ?")
      .get(hashSecret(handle)) as Omit<HandleRow, "handle"> | undefined;
    return row && { ...row, handle };
  }

  /** Starts a possession check of `deviceToken`. */
  setChallenge(handle: string, deviceToken: string, hash: string, expires: number): void {
    this.db
      .prepare(
        `UPDATE handles SET pending_token = ?, challenge_hash = ?, challenge_expires = ?,
           challenge_attempts = 0 WHERE handle_hash = ?`,
      )
      .run(deviceToken, hash, expires, hashSecret(handle));
  }

  /** Counts a wrong code; the challenge is dropped after `max` failures. */
  failChallenge(handle: string, max: number): void {
    this.db
      .prepare(
        `UPDATE handles SET challenge_attempts = challenge_attempts + 1,
           challenge_hash = CASE WHEN challenge_attempts + 1 >= ? THEN NULL ELSE challenge_hash END
         WHERE handle_hash = ?`,
      )
      .run(max, hashSecret(handle));
  }

  /** The check passed: the pending device token becomes the mapping, and the handle works. */
  completeChallenge(handle: string, now: number): void {
    this.db
      .prepare(
        `UPDATE handles SET device_token = pending_token, token_rev = token_rev + 1, token_at = :now,
           used_at = :now, verified = 1, over_at = NULL, pending_token = NULL,
           challenge_hash = NULL, challenge_expires = 0, challenge_attempts = 0
         WHERE handle_hash = :hash`,
      )
      .run({ now, hash: hashSecret(handle) });
  }

  /** The app gave the device token the handle already has. */
  confirmToken(handle: string, now: number): void {
    this.db
      .prepare(
        `UPDATE handles SET token_at = :now, used_at = :now, pending_token = NULL,
           challenge_hash = NULL, challenge_expires = 0, challenge_attempts = 0
         WHERE handle_hash = :hash`,
      )
      .run({ now, hash: hashSecret(handle) });
  }

  /** Notes that the handle is in use, once a day: the table need not say when a push came. */
  used(handle: string, now: number): void {
    this.db
      .prepare("UPDATE handles SET used_at = ? WHERE handle_hash = ? AND used_at <= ?")
      .run(now, hashSecret(handle), now - DAY);
  }

  /** Confirmed handles for `deviceToken` besides this one. */
  countOther(handle: string, environment: ApnsEnvironment, deviceToken: string): number {
    const { n } = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM handles
         WHERE device_token = ? AND environment = ? AND handle_hash != ?`,
      )
      .get(deviceToken, environment, hashSecret(handle)) as { n: number };
    return n;
  }

  delete(handle: string): void {
    this.db.prepare("DELETE FROM handles WHERE handle_hash = ?").run(hashSecret(handle));
  }

  /** Apple calls the phone gone: only if the token is still revision `rev`. Returns whether it was. */
  phoneGone(handle: string, rev: number, now: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE handles SET over_at = COALESCE(over_at, ?), device_token = ''
         WHERE handle_hash = ? AND token_rev = ?`,
      )
      .run(now, hashSecret(handle), rev);
    if (Number(r.changes) === 0) {
      return false;
    }
    this.#emptyLog();
    return true;
  }

  revoke(handle: string, now: number): void {
    this.db
      .prepare(
        `UPDATE handles SET revoked = 1, over_at = COALESCE(over_at, ?), ${OVER}
         WHERE handle_hash = ?`,
      )
      .run(now, hashSecret(handle));
    this.#emptyLog();
  }

  /** Takes away what has had its time; returns how many handles went for each reason. */
  sweep(now: number): { unconfirmed: number; unused: number; over: number } {
    const run = (sql: string, ...values: number[]): number =>
      Number(this.db.prepare(sql).run(...values).changes);
    let went = { unconfirmed: 0, unused: 0, over: 0 };
    this.#tx(() => {
      went = {
        unconfirmed: run(
          "DELETE FROM handles WHERE verified = 0 AND created_at <= ?",
          now - UNCONFIRMED_SECONDS,
        ),
        over: run("DELETE FROM handles WHERE over_at <= ?", now - OVER_SECONDS),
        unused: run(
          `UPDATE handles SET over_at = ?, ${OVER} WHERE over_at IS NULL AND used_at <= ?`,
          now,
          now - UNUSED_SECONDS,
        ),
      };
      // A device token nobody confirmed may be somebody else's.
      run(
        `UPDATE handles SET pending_token = NULL, challenge_hash = NULL, challenge_expires = 0
         WHERE pending_token IS NOT NULL AND challenge_expires <= ?`,
        now,
      );
    });
    this.#emptyLog();
    return went;
  }

  /** Whether the table can be changed: also a full disk shows only when something is written. */
  writable(): boolean {
    try {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      return true;
    } catch {
      return false;
    }
  }

  /** How many handles there are of each kind. */
  counts(): { environment: string; state: string; n: number }[] {
    return this.db
      .prepare(
        `SELECT environment, COUNT(*) AS n, CASE WHEN over_at IS NOT NULL THEN 'over'
           WHEN verified = 1 THEN 'confirmed' ELSE 'unconfirmed' END AS state
         FROM handles GROUP BY environment, state ORDER BY environment, state`,
      )
      .all() as { environment: string; state: string; n: number }[];
  }

  close(): void {
    this.db.close();
  }
}
