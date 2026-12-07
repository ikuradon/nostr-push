import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fillPreferences,
  fillRelays,
  finalizeEvent,
  generateSecretKey,
  type NostrEvent,
} from "@nostr-push/protocol";
import { sampleMetadata, TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { describe, expect, it } from "vitest";
import { makeConfig } from "../src/config.ts";
import { Store, type SubscriptionRow } from "../src/db.ts";
import { Sender } from "../src/delivery/sender.ts";
import { Intake, type IntakeContext } from "../src/intake.ts";
import { createLogger } from "../src/log.ts";
import { Metrics } from "../src/metrics.ts";
import { checkUrl, isPrivateAddress } from "../src/net.ts";
import { commandPolicy, denyAll, pTagPolicy } from "../src/read-policy.ts";

const NOW = 1_800_000_000;
const A = TEST_PUBKEYS.alice;
const vapid = await generateVapidKeys();
const config = makeConfig({
  origin: "https://push.example.com",
  secretKey: TEST_SECRET_KEYS.gateway,
  vapid: { ...vapid, subject: "mailto:admin@example.com" },
  attachedRelays: ["wss://relay.example.com"],
  pushOrigins: [
    { origin: "https://web.push.apple.com" },
    { origin: "https://bridge.example.org", proof: true },
  ],
});

const subRow = (over: Partial<SubscriptionRow> = {}): SubscriptionRow => ({
  id: "sub-1",
  pubkey: A,
  endpoint: "https://web.push.apple.com/send/1",
  endpoint_rev: 1,
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  vapid_key: vapid.publicKey,
  label: null,
  status: "active",
  generation: 1,
  create_id: null,
  created_at: NOW - 86400,
  expires_at: NOW + 86400 * 10,
  preferences: fillPreferences(
    { categories: ["dm", "reply", "mention", "reaction"] },
    sampleMetadata.preferences,
  ),
  relays: fillRelays(undefined),
  private_mutes: null,
  token_hash: "00",
  last_delivery_at: null,
  expiring_sent: 0,
  activation_code: null,
  auth_failures: 0,
  last_test_at: null,
  ...over,
});

const setup = (sub = subRow()) => {
  const store = new Store(":memory:");
  store.insertSubscription(sub);
  const intake = new Intake({
    store,
    config,
    policy: pTagPolicy,
    anonymousLookup: async () => false,
    metrics: new Metrics(),
    logger: createLogger({ sink: () => {} }),
    onQueued: () => {},
    now: () => NOW,
  });
  const ctx = (over: Partial<IntakeContext> = {}): IntakeContext => ({
    sub: store.getSubscription(sub.id) as SubscriptionRow,
    relay: "wss://relay.example.com/",
    group: "public",
    conn: "anon",
    primary: true,
    phase: "live",
    checkpoint: undefined,
    receivedAt: NOW,
    ...over,
  });
  return { store, intake, ctx };
};

const ev = (
  sk: Uint8Array,
  kind: number,
  tags: string[][],
  createdAt = NOW,
  content = "hi",
): NostrEvent => finalizeEvent({ kind, created_at: createdAt, tags, content }, sk);

describe("intake", () => {
  it("dedupes, classifies and commits seen + queue + checkpoint atomically", async () => {
    const { store, intake, ctx } = setup();
    const e = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]]);
    expect(await intake.process(ctx(), e)).toBe("queued");
    expect(await intake.process(ctx(), e)).toBe("duplicate");
    expect(store.queueDepth()).toBe(1);
    expect(store.getCheckpoint("sub-1", "wss://relay.example.com/", "public")).toBe(NOW);
  });

  it("marks baseline events seen without notifying", async () => {
    const { store, intake, ctx } = setup();
    expect(
      await intake.process(ctx({ phase: "baseline" }), ev(TEST_SECRET_KEYS.bob, 1, [["p", A]])),
    ).toBe("baseline");
    expect(store.queueDepth()).toBe(0);
  });

  it("records every evaluated id, including filtered and muted ones", async () => {
    const { store, intake, ctx } = setup(
      subRow({
        preferences: fillPreferences(
          {
            categories: ["reply", "mention"],
            from: { mention: "follows" },
            mutes: { pubkeys: [TEST_PUBKEYS.carol] },
          },
          sampleMetadata.preferences,
        ),
      }),
    );
    const muted = ev(TEST_SECRET_KEYS.carol, 1, [
      ["e", "f".repeat(64), "", "root", A],
      ["p", A],
    ]);
    expect(await intake.process(ctx(), muted)).toBe("muted");
    const notFollowed = ev(TEST_SECRET_KEYS.bob, 1, [
      ["p", A],
      ["p", TEST_PUBKEYS.carol],
    ]);
    expect(await intake.process(ctx(), notFollowed)).toBe("filtered");
    const reaction = ev(TEST_SECRET_KEYS.bob, 7, [["p", A]]);
    expect(await intake.process(ctx(), reaction)).toBe("filtered");
    expect(store.isSeen("sub-1", muted.id) && store.isSeen("sub-1", notFollowed.id)).toBe(true);
    // After a follow, the same event id stays seen: no notification after an unmute/restart.
    store.putList("sub-1", ev(TEST_SECRET_KEYS.alice, 3, [["p", TEST_PUBKEYS.bob]]));
    expect(await intake.process(ctx(), notFollowed)).toBe("duplicate");
    const followed = ev(
      TEST_SECRET_KEYS.bob,
      1,
      [
        ["p", A],
        ["p", TEST_PUBKEYS.carol],
      ],
      NOW,
      "again",
    );
    expect(await intake.process(ctx(), followed)).toBe("queued");
  });

  it("applies the public mute list and suppress ids", async () => {
    const { store, intake, ctx } = setup();
    store.putList("sub-1", ev(TEST_SECRET_KEYS.alice, 10000, [["p", TEST_PUBKEYS.bob]]));
    expect(await intake.process(ctx(), ev(TEST_SECRET_KEYS.bob, 1, [["p", A]]))).toBe("muted");
    const wrap = ev(generateSecretKey(), 1059, [["p", A]], NOW - 3600);
    store.addSuppressed("sub-1", [wrap.id], NOW, 50);
    expect(await intake.process(ctx({ group: "dm", conn: "priv" }), wrap)).toBe("suppressed");
  });

  it("judges freshness by gateway clock and checkpoint (GUIDE §1.4 rule 5)", async () => {
    const { store, intake, ctx } = setup();
    const M = 3600;
    const T = NOW - 7200;
    const old = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], T - M - 1);
    expect(await intake.process(ctx({ phase: "catchup", checkpoint: T }), old)).toBe("stale");
    expect(store.getGap("sub-1")).not.toBeNull();
    const inWindow = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], T - M + 10, "w");
    expect(await intake.process(ctx({ phase: "catchup", checkpoint: T }), inWindow)).toBe("queued");
    const future = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW + M + 1, "f");
    expect(await intake.process(ctx(), future)).toBe("stale");
    const beforeSub = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW - 86400 - 10, "b");
    expect(await intake.process(ctx(), beforeSub)).toBe("stale");
    // Wraps may be up to two days old (NIP-59).
    const wrap = ev(generateSecretKey(), 1059, [["p", A]], NOW - 2 * 86400);
    expect(await intake.process(ctx({ group: "dm", conn: "priv" }), wrap)).toBe("queued");
    const oldWrap = ev(generateSecretKey(), 1059, [["p", A]], NOW - 2 * 86400 - M - 1);
    expect(await intake.process(ctx({ group: "dm", conn: "priv" }), oldWrap)).toBe("stale");
  });

  it("denies privileged-only events the policy refuses; omits previews when not anonymous", async () => {
    const { store, intake, ctx } = setup();
    const notForA = ev(generateSecretKey(), 1059, [["p", TEST_PUBKEYS.bob]]);
    expect(await intake.process(ctx({ group: "dm", conn: "priv" }), notForA)).toBe("not-candidate");
    const restricted = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW, "secret");
    expect(await intake.process(ctx({ conn: "priv" }), restricted)).toBe("queued");
    const queued = store.dueQueue(NOW, 10, []);
    const payload = JSON.parse(queued[0]?.payload ?? "{}") as Record<string, unknown>;
    expect(payload).not.toHaveProperty("preview");
    expect(payload).not.toHaveProperty("from");
    const s2 = setup();
    const intake2 = new Intake({
      store: s2.store,
      config,
      policy: denyAll,
      anonymousLookup: async () => false,
      metrics: new Metrics(),
      logger: createLogger({ sink: () => {} }),
      onQueued: () => {},
      now: () => NOW,
    });
    expect(await intake2.process(s2.ctx({ conn: "priv" }), restricted)).toBe("denied");
  });

  it("never gives from/preview for NIP-70 events", async () => {
    const { store, intake, ctx } = setup();
    await intake.process(ctx(), ev(TEST_SECRET_KEYS.bob, 1, [["p", A], ["-"]], NOW, "protected"));
    const payload = JSON.parse(store.dueQueue(NOW, 1, [])[0]?.payload ?? "{}") as Record<
      string,
      unknown
    >;
    expect(payload.preview).toBeUndefined();
    expect(payload.from).toBeUndefined();
  });
});

describe("sender response handling", () => {
  const run = async (statuses: number[], sub = subRow(), opts: { retryAfter?: number } = {}) => {
    const store = new Store(":memory:");
    store.insertSubscription(sub);
    let now = NOW;
    const sent: { endpoint: string; headers: Record<string, string> }[] = [];
    const gone: string[] = [];
    const sender = new Sender({
      store,
      config,
      logger: createLogger({ sink: () => {} }),
      metrics: new Metrics(),
      now: () => now,
      onGone: (s) => gone.push(s.id),
      transport: async (endpoint, headers) => {
        sent.push({ endpoint, headers });
        const status = statuses.shift() ?? 201;
        return opts.retryAfter !== undefined ? { status, retryAfter: opts.retryAfter } : { status };
      },
    });
    const push = (category = "reply") =>
      store.enqueue({
        sub_id: sub.id,
        endpoint_rev: sub.endpoint_rev,
        payload: JSON.stringify({
          v: 1,
          to: A,
          sub: sub.id,
          id: "a".repeat(64),
          kind: 1,
          category,
        }),
        kind: "event",
        category,
        ttl: 86400,
        urgency: "high",
        deadline: now + 86400,
        next_at: now,
        created_at: now,
      });
    const drain = async (advance = 0) => {
      now += advance;
      sender.start();
      await new Promise((r) => setTimeout(r, 60));
      await sender.stop();
    };
    return { store, sent, gone, push, drain };
  };

  it("marks gone on 410 for the current endpoint revision", async () => {
    const t = await run([410]);
    t.push();
    await t.drain();
    expect(t.gone).toEqual(["sub-1"]);
    expect(t.store.getSubscription("sub-1")?.status).toBe("gone");
  });

  it("ignores a late 410 after the endpoint was replaced", async () => {
    const t = await run([]);
    t.push();
    const sender410 = async () => {
      t.store.updateSubscription("sub-1", { endpoint_rev: 2 });
      return { status: 410 };
    };
    const s = new Sender({
      store: t.store,
      config,
      logger: createLogger({ sink: () => {} }),
      metrics: new Metrics(),
      now: () => NOW,
      onGone: () => {
        throw new Error("must not be gone");
      },
      transport: sender410,
    });
    s.start();
    await new Promise((r) => setTimeout(r, 60));
    await s.stop();
    expect(t.store.getSubscription("sub-1")?.status).toBe("active");
  });

  it("retries 413 once as wake-only", async () => {
    const t = await run([413, 201]);
    t.push();
    await t.drain();
    expect(t.sent).toHaveLength(2);
    expect(t.store.queueDepth()).toBe(0);
  });

  it("backs off per host on 429 with Retry-After", async () => {
    const t = await run([429], subRow(), { retryAfter: 120 });
    t.push();
    await t.drain();
    t.push();
    await t.drain();
    expect(t.sent).toHaveLength(1);
    expect(t.store.queueDepth()).toBe(2);
    await t.drain(121);
    expect(t.sent).toHaveLength(3);
  });

  it("never marks a bridge gone on 401/403; others after three key failures", async () => {
    const bridge = await run(
      [401, 403, 401, 403],
      subRow({ endpoint: "https://bridge.example.org/v1/apns/production/h" }),
    );
    for (let i = 0; i < 4; i++) {
      bridge.push();
    }
    await bridge.drain();
    expect(bridge.gone).toEqual([]);
    const other = await run([401, 401, 401]);
    for (let i = 0; i < 3; i++) {
      other.push();
    }
    await other.drain();
    expect(other.gone).toEqual(["sub-1"]);
  });

  it("sets TTL, Urgency, aes128gcm and VAPID with the bound key", async () => {
    const t = await run([201]);
    t.push();
    await t.drain();
    const h = t.sent[0]?.headers ?? {};
    expect(h.TTL).toBe("86400");
    expect(h.Urgency).toBe("high");
    expect(h["Content-Encoding"]).toBe("aes128gcm");
    expect(h.Authorization).toContain(`k=${vapid.publicKey}`);
    expect(t.store.getSubscription("sub-1")?.last_delivery_at).toBe(NOW);
  });
});

describe("endpoint rules", () => {
  it("refuses private, loopback, mapped and link-local addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "100.64.0.1",
      "169.254.1.1",
      "192.168.0.1",
      "::1",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "0.0.0.0",
      "224.0.0.1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
    expect(() => checkUrl("http://push.example.com/x", { allowInsecure: false })).toThrow();
    expect(() => checkUrl("https://user@push.example.com/x", { allowInsecure: false })).toThrow();
    expect(() => checkUrl("https://127.0.0.1/x", { allowInsecure: false })).toThrow();
    expect(checkUrl("https://push.example.com/x", { allowInsecure: false }).host).toBe(
      "push.example.com",
    );
  });
});

describe("read policy plugin", () => {
  it("talks JSON lines and denies on errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nostr-push-policy-"));
    const script = join(dir, "policy.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  process.stdout.write(JSON.stringify({ id: m.id, result: m.who === "anonymous" ? "deny" : "allow" }) + "\\n");
});`,
      { mode: 0o755 },
    );
    const p = commandPolicy(script);
    const e = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]]);
    expect(await p.mayRead(A, e)).toBe("allow");
    expect(await p.mayRead("anonymous", e)).toBe("deny");
    p.close();
    const missing = commandPolicy(join(dir, "does-not-exist"), 200);
    expect(await missing.mayRead(A, e)).toBe("deny");
    missing.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
