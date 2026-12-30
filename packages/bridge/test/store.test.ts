/** What the table holds, for how long, and that a delivery uses it as it is at that moment. */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { utf8Encode } from "@nostr-push/protocol";
import { encryptAes128gcm, vapidAuthorization } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashSecret } from "../src/store.ts";
import {
  type Ctx,
  call,
  DEVICE_TOKEN,
  type Issued,
  issue,
  lastChallenge,
  newDevice,
  push,
  setup,
  verify,
} from "./support/bridge.ts";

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

const HOUR = 3600;
const DAY = 24 * HOUR;
const rows = () => ctx.store.db.prepare("SELECT * FROM handles").all();

/** What the app does at each start: it gives its device token. */
const start = (h: { handle: string; handle_secret: string }, token = DEVICE_TOKEN) =>
  call(
    ctx,
    "PUT",
    `/v1/handles/${h.handle}/token`,
    { device_token: token },
    { authorization: `Bearer ${h.handle_secret}` },
  );

describe("what is kept goes away", () => {
  it("drops an unconfirmed handle after an hour", async () => {
    await call(ctx, "POST", "/v1/handles", {
      device_token: DEVICE_TOKEN,
      vapid_public_key: ctx.vapid.publicKey,
    });
    ctx.now.t += HOUR - 1;
    ctx.bridge.sweep();
    // Its device token went with the code: nobody has shown that it is theirs.
    expect(rows()).toMatchObject([{ device_token: "", pending_token: null }]);
    ctx.now.t += 1;
    ctx.bridge.sweep();
    expect(rows()).toEqual([]);
  });

  it.each([
    [
      "revoked",
      (h: Issued) =>
        call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, {
          authorization: `Bearer ${h.handle_secret}`,
        }),
    ],
    [
      "gone at Apple",
      (h: Issued) => {
        ctx.apns.answers.push({ status: 410, reason: "Unregistered" });
        return push(ctx, h.endpoint);
      },
    ],
    [
      "not used for 90 days",
      async () => {
        ctx.now.t += 90 * DAY;
        ctx.bridge.sweep();
      },
    ],
  ])("answers 410 for 30 days once a handle is %s, without its device token", async (_, end) => {
    const h = await issue(ctx);
    await end(h);
    ctx.now.t += 30 * DAY - 1;
    ctx.bridge.sweep();
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect(rows()).toMatchObject([{ device_token: "", pending_token: null }]);
    ctx.now.t += 1;
    ctx.bridge.sweep();
    expect(rows()).toEqual([]);
    expect((await push(ctx, h.endpoint)).status).toBe(401);
  });

  it("keeps a quiet handle as long as the app is opened or a push comes", async () => {
    const h = await issue(ctx);
    ctx.now.t += 80 * DAY;
    // The same device token: no push to the phone.
    expect(await start(h)).toMatchObject({ status: 200, body: { verification: "verified" } });
    expect(ctx.apns.sent).toHaveLength(0);
    ctx.now.t += 80 * DAY;
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    ctx.now.t += 80 * DAY;
    ctx.bridge.sweep();
    expect((await push(ctx, h.endpoint)).status).toBe(201);
  });

  it("brings a handle back that was over, but not a revoked one", async () => {
    const h = await issue(ctx);
    ctx.now.t += 90 * DAY;
    ctx.bridge.sweep();
    expect((await start(h)).status).toBe(202);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect((await verify(ctx, h)).status).toBe(200);
    expect((await push(ctx, h.endpoint)).status).toBe(201);
    await call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, {
      authorization: `Bearer ${h.handle_secret}`,
    });
    expect((await start(h)).status).toBe(410);
  });
});

describe("the file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bridge-store-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Whether any file of the database has it, as whoever copies the folder would find it. */
  const onDisk = (needle: string | Buffer): boolean =>
    readdirSync(dir).some((name) => readFileSync(join(dir, name)).includes(needle));

  it("holds neither handles, secrets, codes nor pushes", async () => {
    const path = join(dir, "bridge.sqlite");
    await ctx.close();
    ctx = await setup({ dbPath: path });
    const h = await issue(ctx);
    const pushed = Buffer.from("a body that is not opened here");
    expect((await push(ctx, h.endpoint, { body: pushed })).status).toBe(201);
    await start(h, "cd".repeat(32));
    const code = lastChallenge(ctx);
    expect(onDisk(DEVICE_TOKEN)).toBe(true);
    for (const needle of [h.handle, h.handle_secret, code, pushed, pushed.toString("base64")]) {
      expect(onDisk(needle)).toBe(false);
    }
    // A revoked handle leaves nothing that leads to a phone.
    await call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, {
      authorization: `Bearer ${h.handle_secret}`,
    });
    expect(onDisk(DEVICE_TOKEN)).toBe(false);
    expect(onDisk("cd".repeat(32))).toBe(false);
  });

  it("holds no device token of a phone that is gone, or that was replaced or never confirmed", async () => {
    await ctx.close();
    ctx = await setup({ dbPath: join(dir, "bridge.sqlite") });
    const h = await issue(ctx);
    const next = "cd".repeat(32);
    await start(h, next);
    expect((await verify(ctx, h)).status).toBe(200);
    ctx.bridge.sweep();
    expect(onDisk(DEVICE_TOKEN)).toBe(false);
    ctx.apns.answers.push({ status: 410, reason: "Unregistered" });
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    expect(onDisk(next)).toBe(false);
    ctx.apns.answers.push({ status: 400, reason: "BadDeviceToken" });
    expect((await start(h, "ef".repeat(32))).status).toBe(400);
    ctx.now.t += 600;
    ctx.bridge.sweep();
    expect(onDisk("ef".repeat(32))).toBe(false);
  });

  it("is cleaned later when a backup is reading it, and holds up nobody meanwhile", async () => {
    const path = join(dir, "bridge.sqlite");
    await ctx.close();
    ctx = await setup({ dbPath: path });
    const h = await issue(ctx);
    const backup = new DatabaseSync(path);
    backup.exec("BEGIN");
    backup.prepare("SELECT * FROM handles").all();
    const began = performance.now();
    await call(ctx, "DELETE", `/v1/handles/${h.handle}`, undefined, {
      authorization: `Bearer ${h.handle_secret}`,
    });
    expect(performance.now() - began).toBeLessThan(1000);
    expect((await push(ctx, h.endpoint)).status).toBe(410);
    backup.exec("COMMIT");
    backup.close();
    ctx.bridge.sweep();
    expect(onDisk(DEVICE_TOKEN)).toBe(false);
  });

  it("of the example goes on: confirmed handles work, revoked ones answer 410", async () => {
    const path = join(dir, "example.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE handles (
        handle TEXT PRIMARY KEY, environment TEXT NOT NULL, device_token TEXT NOT NULL,
        token_rev INTEGER NOT NULL DEFAULT 0, token_invalid INTEGER NOT NULL DEFAULT 0,
        vapid_key TEXT NOT NULL, secret_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0, pending_token TEXT,
        challenge_hash TEXT, challenge_expires INTEGER NOT NULL DEFAULT 0,
        challenge_attempts INTEGER NOT NULL DEFAULT 0
      );
      PRAGMA user_version = 1;
    `);
    const insert = old.prepare(
      `INSERT INTO handles (handle, environment, device_token, vapid_key, secret_hash, revoked,
         created_at, verified) VALUES (?, 'production', ?, ?, ?, ?, 1, ?)`,
    );
    const key = ctx.vapid.publicKey;
    const secret = "a secret of the example";
    insert.run("works", DEVICE_TOKEN, key, hashSecret(secret), 0, 1);
    insert.run("revoked", DEVICE_TOKEN, key, hashSecret(secret), 1, 1);
    insert.run("unconfirmed", DEVICE_TOKEN, key, hashSecret(secret), 0, 0);
    old.close();

    const vapid = ctx.vapid;
    await ctx.close();
    ctx = await setup({ dbPath: path });
    ctx.vapid = vapid;
    const at = (handle: string) => `${ctx.config.origin}/v1/apns/production/${handle}`;
    expect((await push(ctx, at("works"))).status).toBe(201);
    expect((await start({ handle: "works", handle_secret: secret })).status).toBe(200);
    expect((await push(ctx, at("revoked"))).status).toBe(410);
    expect(rows()).toHaveLength(2);
    await ctx.close();
    // Opened again, the file stays as it is.
    ctx = await setup({ dbPath: path });
    expect(rows()).toHaveLength(2);
  });
});
