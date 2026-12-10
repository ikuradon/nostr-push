/**
 * DM notifications off (`config.dm`, `DM_NOTIFICATIONS`; on by default only with a read
 * policy): `dm` is not advertised and is refused with `400 preference`, no DM REQ and, without
 * mixed-ACL kinds, no privileged connection (no AUTH) is opened, `/healthz` does not depend on
 * it, and a `dm` stored from before reports `readiness.dm: "none"`.
 */
import { unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, makeConfig } from "../src/config.ts";
import { DM_OFF_MESSAGE } from "../src/gateway.ts";
import { denyAll } from "../src/read-policy.ts";
import { createHarness, type Harness, isWireOf, note, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;

const vapid = await generateVapidKeys();
const base = {
  origin: "https://push.example.com",
  secretKey: TEST_SECRET_KEYS.gateway,
  vapid: { ...vapid, subject: "mailto:admin@example.com" },
  attachedRelays: ["wss://relay.example.com"],
};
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

describe("DM notifications setting", () => {
  it("follows the read policy unless set", () => {
    expect(makeConfig(base).dm).toBe(false);
    expect(makeConfig({ ...base, mayRead: { type: "deny" } }).dm).toBe(false);
    expect(makeConfig({ ...base, mayRead: { type: "p-tag" } }).dm).toBe(true);
    expect(makeConfig({ ...base, mayRead: { type: "p-tag" }, dm: false }).dm).toBe(false);
    expect(loadConfig(env({ MAY_READ: "deny" })).dm).toBe(false);
    expect(loadConfig(env({})).dm).toBe(false);
    expect(loadConfig(env({ MAY_READ: "p-tag" })).dm).toBe(true);
    expect(loadConfig(env({ MAY_READ: "p-tag", DM_NOTIFICATIONS: "" })).dm).toBe(true);
    expect(loadConfig(env({ MAY_READ: "p-tag", DM_NOTIFICATIONS: "0" })).dm).toBe(false);
    expect(loadConfig(env({ MAY_READ: "p-tag", DM_NOTIFICATIONS: "1" })).dm).toBe(true);
    expect(loadConfig(env({ MAY_READ: "deny", DM_NOTIFICATIONS: "0" })).dm).toBe(false);
  });

  it("refuses DM_NOTIFICATIONS=1 without a read policy, and other values", () => {
    expect(() => loadConfig(env({ MAY_READ: "deny", DM_NOTIFICATIONS: "1" }))).toThrow(
      /DM_NOTIFICATIONS=1 needs a read policy/,
    );
    expect(() => loadConfig(env({ DM_NOTIFICATIONS: "1" }))).toThrow(/needs a read policy/);
    for (const command of ["command:", "command:   ", "command:\t"]) {
      expect(() => loadConfig(env({ MAY_READ: command }))).toThrow(/needs a command path/);
      expect(() => loadConfig(env({ MAY_READ: command, DM_NOTIFICATIONS: "1" }))).toThrow(
        /needs a command path/,
      );
    }
    expect(loadConfig(env({ MAY_READ: "command:/usr/local/bin/may-read" })).dm).toBe(true);
    expect(() => loadConfig(env({ MAY_READ: "p-tag", DM_NOTIFICATIONS: "yes" }))).toThrow(
      /DM_NOTIFICATIONS must be 0 or 1/,
    );
  });
});

describe("gateway with DM notifications off", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const healthz = async () => {
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("advertises no dm, refuses it, opens no privileged connection and stays healthy", async () => {
    // AUTH would fail: with the privileged connection in use /healthz would be 503.
    h.relay.rejectAuth = true;
    await h.start({ dm: false }, { policy: denyAll });
    const meta = h.gateway.metadata();
    expect(meta.preferences.categories).toEqual(["reply", "mention", "repost", "reaction"]);
    const wk = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    expect(((await wk.json()) as typeof meta).preferences.categories).not.toContain("dm");

    const dev = await h.push.device("alice");
    const refused = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: dev.endpoint,
      keys: dev.keys,
      vapid_public_key: h.vapid.publicKey,
      preferences: { categories: ["dm", "reply"] },
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: "preference" });

    // Defaults are the advertised categories except dm: here every advertised one.
    const sub = await h.subscribe(alice, dev);
    expect(sub.preferences.categories).toEqual(["reply", "mention", "repost", "reaction"]);
    const patched = await h.nip98(alice, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 2,
      preferences: { categories: ["dm", "reply"] },
    });
    expect(patched.status).toBe(400);
    expect(patched.body).toMatchObject({ error: "preference" });

    await h.ready();
    const health = await healthz();
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      ok: true,
      detail: {
        relays: [
          {
            url: h.relay.url,
            privileged: false,
            subscribed: true,
            caughtUp: true,
            probeAgeSeconds: { anon: expect.any(Number) },
          },
        ],
      },
    });
    expect(h.relay.connections).toBe(1);
    expect(h.relay.openConnections).toBe(1);
    expect(h.relay.auths).toBe(0);
    expect(h.gateway.watchers[0]?.priv.state).toBe("disconnected");
    expect(h.relay.reqs.some((r) => isWireOf(r.subId, "priv"))).toBe(false);
    expect(
      h.relay.reqs.some((r) =>
        r.filters.some((f) => (f.kinds ?? []).some((k) => k === 1059 || k === 4)),
      ),
    ).toBe(false);
    const metrics = h.gateway.metricsText();
    expect(metrics).toContain('nostr_push_relay_probe_age_seconds{conn="anon"');
    expect(metrics).not.toContain('nostr_push_relay_probe_age_seconds{conn="priv"');

    // Public notifications are unchanged (anonymous connection, no read policy needed).
    h.relay.publish(note(bob, [["p", A]], "hi", unixNow()));
    const p = await waitFor(() => h.push.for("alice")[0]);
    expect(p).toMatchObject({ to: A, sub: sub.id, category: "mention" });
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body).toMatchObject({
      readiness: { public: "ok", dm: "off" },
      relays: [{ url: h.relay.url, state: { public: "caught-up" }, message: null }],
    });
  });

  it("a dm stored from before: kept, not watched, readiness none", async () => {
    await h.start();
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm", "reply"] } });
    await h.ready();
    const reqsBefore = h.relay.reqs.length;
    const authsBefore = h.relay.auths;
    await h.restart({ dm: false }, { policy: denyAll });
    await h.ready();
    // Both sockets of the first run are closed; the second run opens only the anonymous one.
    await waitFor(() => h.relay.openConnections === 1, 8000, "one open connection");
    expect(h.relay.auths).toBe(authsBefore);
    expect(h.relay.reqs.slice(reqsBefore).some((r) => isWireOf(r.subId, "priv"))).toBe(false);
    expect((await healthz()).status).toBe(200);
    // Its DM checkpoints are kept (the catch-up point if DM comes back) but no cursor: two days
    // old, they do not show in the cursor lag.
    const store = h.gateway.store;
    store.db
      .prepare("UPDATE checkpoints SET checkpoint = checkpoint - 172800 WHERE grp = 'dm'")
      .run();
    expect(store.allCheckpoints().some((c) => c.sub_id === sub.id && c.grp === "dm")).toBe(true);
    const lag = /^nostr_push_cursor_lag_seconds (\d+)$/m.exec(h.gateway.metricsText())?.[1];
    expect(Number(lag)).toBeLessThan(3600);

    const read = await h.nip98(alice, "GET", `/subscriptions/${sub.id}`);
    expect((read.body as { preferences: { categories: string[] } }).preferences.categories).toEqual(
      ["dm", "reply"],
    );
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body).toMatchObject({
      readiness: { public: "ok", dm: "none" },
      relays: [
        {
          url: h.relay.url,
          state: { public: "caught-up", dm: "not-covered" },
          message: DM_OFF_MESSAGE,
        },
      ],
    });
    // Narrowing to advertised categories is accepted.
    const patched = await h.nip98(alice, "PATCH", `/subscriptions/${sub.id}`, {
      generation: 2,
      preferences: { categories: ["reply"] },
    });
    expect(patched.status).toBe(200);
    const after = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(after.body).toMatchObject({ readiness: { public: "ok", dm: "off" } });
  });

  it("mixed-ACL kinds (PRIVILEGED_PUBLIC_KINDS) open the privileged connection, never for DM", async () => {
    // A subscription with dm stored while DM was on, then DM off with a mixed-ACL kind.
    await h.start();
    const dev = await h.push.device("alice");
    await h.subscribe(alice, dev, { preferences: { categories: ["dm", "reply", "mention"] } });
    await h.ready();
    const from = h.relay.reqs.length;
    await h.restart({ dm: false, privilegedPublicKinds: [1] }, { policy: denyAll });
    await h.ready();
    expect(h.gateway.watchers[0]?.privileged).toBe(true);
    const authed = h.relay.auths;
    expect(authed).toBeGreaterThan(0);
    // The privileged connection carries the mixed-ACL kind only.
    const priv = h.relay.reqs.slice(from).filter((r) => isWireOf(r.subId, "priv"));
    expect(priv.length).toBeGreaterThan(0);
    for (const r of [...priv, ...h.relay.reqs.slice(from)]) {
      for (const f of r.filters) {
        expect((f.kinds ?? []).filter((k) => k === 1059 || k === 4)).toEqual([]);
      }
    }
    expect(priv.every((r) => r.filters.every((f) => (f.kinds ?? []).every((k) => k === 1)))).toBe(
      true,
    );
    // Its health then depends on that connection: a failed AUTH makes /healthz 503.
    h.relay.rejectAuth = true;
    h.gateway.watchers[0]?.priv.reconnect();
    await waitFor(async () => (await healthz()).status === 503, 8000, "503 on a failed AUTH");
  });

  it("queued DM pushes are not sent once DM is off, also after a restart", async () => {
    await h.start();
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm", "reply"] } });
    await h.ready();
    const now = unixNow();
    const row = (category: string) => ({
      sub_id: sub.id,
      endpoint_rev: 1,
      payload: JSON.stringify({ v: 1, to: A, sub: sub.id, id: "00".repeat(32), category }),
      kind: "event" as const,
      category,
      ttl: 86400,
      urgency: "high" as const,
      deadline: now + 86400,
      // Not due before the restart.
      next_at: now + 3600,
      created_at: now,
    });
    const dmRow = h.gateway.store.enqueue(row("dm"));
    const replyRow = h.gateway.store.enqueue(row("reply"));
    await h.restart({ dm: false }, { policy: denyAll });
    h.gateway.store.updateQueue(dmRow, { next_at: now });
    h.gateway.store.updateQueue(replyRow, { next_at: now });
    h.gateway.sender.kick();
    await waitFor(() => h.gateway.store.queueDepth() === 0, 8000, "queue drained");
    const pushes = await waitFor(() => h.push.for("alice").length > 0 && h.push.for("alice"));
    expect(pushes.map((p) => p.category)).toEqual(["reply"]);
    expect(h.gateway.metricsText()).toContain('nostr_push_pushes_total{result="dm_off"} 1');
  });
});
