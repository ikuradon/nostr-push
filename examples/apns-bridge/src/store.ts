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
}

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
        created_at INTEGER NOT NULL
      );
    `);
  }

  insert(row: HandleRow): void {
    this.db
      .prepare(
        `INSERT INTO handles (handle, environment, device_token, token_rev, token_invalid,
           vapid_key, secret_hash, revoked, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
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
