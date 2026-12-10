/** Admin CLI (`nostr-push-admin`): stats, list and delete on the gateway database. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import { createHarness, type Harness, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;

describe("admin CLI", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const create = async (sk: Uint8Array, name: string) => {
    const dev = await h.push.device(name);
    const r = await h.nip98(sk, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    return { ...r, dev };
  };

  it("stats, list and delete while the gateway runs", async () => {
    await h.start();
    const a = await create(alice, "a1");
    const b = await create(bob, "b1");
    await h.ready();
    const watcher = h.gateway.watchers[0];
    expect(watcher?.hasSubscription(a.body?.id as string)).toBe(true);
    const run = (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = runAdmin(argv, {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        env: { DB_PATH: h.dbPath },
      });
      return { code, out, err };
    };

    const stats = run("stats");
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.out[0] as string)).toEqual({
      subscriptions: 2,
      pubkeys: 2,
      by_status: { active: 2 },
    });
    const list = run("list", "--pubkey", TEST_PUBKEYS.alice);
    expect(list.code).toBe(0);
    expect(list.out.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({
        id: a.body?.id,
        pubkey: TEST_PUBKEYS.alice,
        status: "active",
        endpoint_origin: new URL(a.dev.endpoint).origin,
      }),
    ]);
    const all = run("--db", h.dbPath, "list");
    expect(all.out).toHaveLength(2);
    // No endpoints, keys or tokens.
    expect(all.out.join("\n")).not.toContain(a.dev.endpoint);
    expect(all.out.join("\n")).not.toContain(a.dev.keys.p256dh);

    const del = run("delete", a.body?.id as string, "nope");
    expect(del.code).toBe(1);
    expect(del.out).toEqual([JSON.stringify({ deleted: a.body?.id, pubkey: TEST_PUBKEYS.alice })]);
    expect(del.err).toEqual(["not found: nope"]);
    // The running gateway answers 404 at once and takes it off the relay at maintenance.
    const gone = await h.bearer(
      a.body?.token as string,
      "GET",
      `/subscriptions/${a.body?.id}/relays`,
    );
    expect(gone.status).toBe(404);
    h.gateway.maintenance();
    expect(watcher?.hasSubscription(a.body?.id as string)).toBe(false);
    expect(watcher?.hasSubscription(b.body?.id as string)).toBe(true);
    await waitFor(() => h.gateway.health().ok, 8000, "healthy after the removal");

    const byPubkey = run("delete", "--pubkey", TEST_PUBKEYS.bob.toUpperCase());
    expect(byPubkey.code).toBe(0);
    expect(byPubkey.out).toHaveLength(1);
    expect(run("delete", "--pubkey", TEST_PUBKEYS.bob).code).toBe(1);
    expect(JSON.parse(run("stats").out[0] as string)).toMatchObject({ subscriptions: 0 });
  });

  it("usage errors and a missing database", () => {
    const run = (argv: string[], dbPath = join(h.dir, "gateway.sqlite")) => {
      const err: string[] = [];
      const code = runAdmin(argv, {
        out: () => {},
        err: (l) => err.push(l),
        env: { DB_PATH: dbPath },
      });
      return { code, err };
    };
    expect(run([]).code).toBe(2);
    expect(run(["frobnicate"]).code).toBe(2);
    expect(run(["delete"]).code).toBe(2);
    expect(run(["delete", "x", "--pubkey", TEST_PUBKEYS.bob]).code).toBe(2);
    expect(run(["list", "--pubkey", "zz"]).err).toEqual([
      "--pubkey takes a 64-character hex pubkey",
    ]);
    expect(run(["--db"]).code).toBe(2);
    const notDb = join(h.dir, "not-a-database.sqlite");
    writeFileSync(notDb, "x".repeat(4096));
    const bad = run(["stats"], notDb);
    expect(bad.code).toBe(2);
    expect(bad.err).toHaveLength(1);
    expect(bad.err[0]).toMatch(/^cannot open .*not-a-database\.sqlite: /);
    const missing = run(["stats"], join(h.dir, "missing.sqlite"));
    expect(missing.code).toBe(2);
    expect(missing.err[0]).toMatch(/^no database at /);
  });
});
