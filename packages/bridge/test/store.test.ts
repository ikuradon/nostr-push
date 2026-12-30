/** Review round 2: handle re-read after the body, and schema upgrades. */

import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { utf8Encode } from "@nostr-push/protocol";
import { encryptAes128gcm, vapidAuthorization } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HandleStore, SCHEMA_VERSION } from "../src/store.ts";
import { type Ctx, call, issue, newDevice, setup, verify } from "./support/bridge.ts";

let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

/**
 * Starts a delivery, lets the bridge authenticate it from the headers, runs `meanwhile`
 * while the body is still arriving, then finishes the body.
 */
const slowDelivery = async (endpoint: string, meanwhile: () => Promise<void>) => {
  const device = await newDevice();
  const body = Buffer.from(
    await encryptAes128gcm(utf8Encode('{"v":1}'), device.ua.publicKey, device.auth),
  );
  const authorization = await vapidAuthorization(endpoint, ctx.vapid, "mailto:admin@example.com", {
    now: ctx.now.t,
  });
  const url = new URL(`${ctx.base}${new URL(endpoint).pathname}`);
  return new Promise<number>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        headers: {
          authorization,
          "content-encoding": "aes128gcm",
          ttl: "60",
          "content-length": String(body.length),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.write(body.subarray(0, 10));
    // Give the server time to verify the VAPID JWT on the headers alone.
    setTimeout(() => {
      meanwhile().then(() => req.end(body.subarray(10)), reject);
    }, 150);
  });
};

describe("delivery re-reads the handle after the body", () => {
  it("honours a revocation that completed while the body was arriving", async () => {
    const h = await issue(ctx);
    const status = await slowDelivery(h.endpoint, async () => {
      const r = await call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, {
        authorization: `Bearer ${h.handle_secret}`,
      });
      expect(r.status).toBe(204);
    });
    expect(status).toBe(410);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("uses a device token verified while the body was arriving", async () => {
    const h = await issue(ctx);
    const next = "cd".repeat(32);
    const status = await slowDelivery(h.endpoint, async () => {
      const bearer = { authorization: `Bearer ${h.handle_secret}` };
      expect(
        (await call(ctx, "PUT", `/v1/handles/${h.handle}/token`, { device_token: next }, bearer))
          .status,
      ).toBe(202);
      expect((await verify(ctx, h)).status).toBe(200);
    });
    expect(status).toBe(201);
    const alerts = ctx.apns.sent.filter((r) => r.headers["apns-push-type"] === "alert");
    expect(alerts.map((r) => r.deviceToken)).toEqual([next]);
  });
});

describe("schema migrations", () => {
  const PREVIOUS = `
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
    );`;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "apns-bridge-migrate-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("adds the possession columns and keeps earlier handles delivering", () => {
    const path = join(dir, "bridge.sqlite");
    const old = new DatabaseSync(path);
    old.exec(PREVIOUS);
    old
      .prepare(
        `INSERT INTO handles (handle, environment, device_token, vapid_key, secret_hash, created_at)
         VALUES ('h1', 'production', 'ab', 'key', 'hash', 1)`,
      )
      .run();
    old.close();

    const store = new HandleStore(path);
    expect(store.get("h1")).toMatchObject({
      verified: 1,
      pending_token: null,
      challenge_hash: null,
      challenge_attempts: 0,
    });
    // New handles still start unverified, and the challenge columns work.
    store.setChallenge("h1", "cd", "hash2", 100);
    store.completeChallenge("h1");
    expect(store.get("h1")).toMatchObject({ device_token: "cd", verified: 1, token_rev: 1 });
    expect(
      (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SCHEMA_VERSION);
    store.close();
    // Idempotent.
    const again = new HandleStore(path);
    expect(again.get("h1")?.device_token).toBe("cd");
    again.close();
  });

  it("a new file starts at the current version with unverified handles by default", () => {
    const store = new HandleStore(join(dir, "new.sqlite"));
    store.db
      .prepare(
        `INSERT INTO handles (handle, environment, device_token, vapid_key, secret_hash, created_at)
         VALUES ('h2', 'production', 'ab', 'key', 'hash', 1)`,
      )
      .run();
    expect(store.get("h2")?.verified).toBe(0);
    store.close();
  });
});
