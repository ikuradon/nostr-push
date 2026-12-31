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
import { loadConfig, makeConfig } from "../src/config.ts";
import { Store, type SubscriptionRow } from "../src/db.ts";
import { Sender } from "../src/delivery/sender.ts";
import { clientKey } from "../src/http/server.ts";
import { Intake, type IntakeContext } from "../src/intake.ts";
import { createLogger } from "../src/log.ts";
import { Metrics } from "../src/metrics.ts";
import { checkUrl, isPrivateAddress } from "../src/net.ts";
import { commandPolicy, denyAll, functionPolicy, pTagPolicy } from "../src/read-policy.ts";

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
  proven: 0,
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
    signsZaps: async () => undefined,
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
    expect(store.getCheckpoint("sub-1", "wss://relay.example.com/", "public", "anon")).toBe(NOW);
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

  it("a dislike does not ring, a like does (NIP-25)", async () => {
    const { store, intake, ctx } = setup();
    const reaction = (content: string) => ev(TEST_SECRET_KEYS.bob, 7, [["p", A]], NOW, content);
    expect(await intake.process(ctx(), reaction("-"))).toBe("not-candidate");
    expect(await intake.process(ctx(), reaction("+"))).toBe("queued");
    expect(store.queueDepth()).toBe(1);
  });

  it("a legacy from none still in a row (before the upgrade) lets nothing through", async () => {
    const { intake, ctx } = setup(
      subRow({
        preferences: {
          categories: ["reply", "mention"],
          from: { mention: "none" as never },
          mutes: {},
          public_mute_list: false,
        },
      }),
    );
    expect(await intake.process(ctx(), ev(TEST_SECRET_KEYS.bob, 1, [["p", A]]))).toBe("filtered");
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
      signsZaps: async () => undefined,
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
      "::7f00:1",
      "100::1",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "fec0::1",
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
  it("talks JSON lines and reports failures as error (deny, not seen)", async () => {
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
    expect(await missing.mayRead(A, e)).toBe("error");
    missing.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("review round 1: intake", () => {
  const intakeWith = (store: Store, policy: Parameters<typeof functionPolicy>[0]) =>
    new Intake({
      store,
      config,
      policy: functionPolicy(policy, 100),
      anonymousLookup: async () => false,
      signsZaps: async () => undefined,
      metrics: new Metrics(),
      logger: createLogger({ sink: () => {} }),
      onQueued: () => {},
      now: () => NOW,
    });

  it("applies pubkey mutes to kind-4 DMs", async () => {
    const { intake, ctx } = setup(
      subRow({
        preferences: fillPreferences(
          { categories: ["dm"], mutes: { pubkeys: [TEST_PUBKEYS.bob] } },
          sampleMetadata.preferences,
        ),
      }),
    );
    const dm = ev(TEST_SECRET_KEYS.bob, 4, [["p", A]], NOW, "ciphertext?iv=x");
    expect(await intake.process(ctx({ group: "dm", conn: "priv" }), dm)).toBe("muted");
  });

  it("does not mark an event seen when the read policy fails transiently", async () => {
    const { store, ctx } = setup();
    const restricted = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW, "secret");
    const failing = intakeWith(store, () => {
      throw new Error("policy backend down");
    });
    expect(await failing.process(ctx({ conn: "priv" }), restricted)).toBe("deferred");
    expect(store.isSeen("sub-1", restricted.id)).toBe(false);
    const slow = intakeWith(store, () => new Promise(() => {}));
    expect(await slow.process(ctx({ conn: "priv" }), restricted)).toBe("deferred");
    expect(store.isSeen("sub-1", restricted.id)).toBe(false);
    // Once the policy answers, the same event is evaluated again and delivered.
    const ok = intakeWith(store, () => "allow");
    expect(await ok.process(ctx({ conn: "priv" }), restricted)).toBe("queued");
    // A definite deny is final.
    const denied = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW, "other");
    expect(await intakeWith(store, () => "deny").process(ctx({ conn: "priv" }), denied)).toBe(
      "denied",
    );
    expect(store.isSeen("sub-1", denied.id)).toBe(true);
  });

  it("commits against the live lease, not the watcher's snapshot", async () => {
    const { store, intake, ctx } = setup(subRow({ expires_at: NOW + 60 }));
    const stale = ctx();
    // Renewed after the snapshot was taken, then the original expiry passes.
    store.updateSubscription("sub-1", { expires_at: NOW + 86400 });
    const later = { ...stale, sub: { ...stale.sub, expires_at: NOW - 1 } };
    expect(await intake.process(later, ev(TEST_SECRET_KEYS.bob, 1, [["p", A]]))).toBe("queued");
    // Deleted after the snapshot: nothing is queued.
    store.deleteSubscription("sub-1");
    store.insertSubscription(subRow({ id: "sub-2" }));
    expect(await intake.process(stale, ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW, "x"))).toBe(
      "expired",
    );
    expect(store.queueDepth()).toBe(0);
  });

  it("writes nothing for a subscription deleted while its read decision was pending", async () => {
    let resolve: (d: "allow" | "deny") => void = () => {};
    const decide = () =>
      new Promise<"allow" | "deny">((r) => {
        resolve = r;
      });
    const { store, ctx } = setup();
    const pending = new Intake({
      store,
      config,
      policy: functionPolicy((who) => (who === "anonymous" ? "deny" : decide()), 10000),
      anonymousLookup: async () => false,
      signsZaps: async () => undefined,
      metrics: new Metrics(),
      logger: createLogger({ sink: () => {} }),
      onQueued: () => {},
      now: () => NOW,
    });
    const tick = () => new Promise((r) => setTimeout(r, 20));

    // Denied after the deletion: the seen id must not come back.
    const denied = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW, "denied");
    let run = pending.process(ctx({ conn: "priv" }), denied);
    await tick();
    store.deleteSubscription("sub-1");
    resolve("deny");
    expect(await run).toBe("denied");
    expect(store.isSeen("sub-1", denied.id)).toBe(false);

    // Allowed but stale in a catch-up after the deletion: no seen id and no gap row either.
    store.insertSubscription(subRow());
    const old = ev(TEST_SECRET_KEYS.bob, 1, [["p", A]], NOW - 7200, "old");
    run = pending.process(
      ctx({ conn: "priv", phase: "catchup", checkpoint: NOW, primary: false }),
      old,
    );
    await tick();
    store.deleteSubscription("sub-1");
    resolve("allow");
    expect(await run).toBe("stale");
    expect(store.isSeen("sub-1", old.id)).toBe(false);
    expect(store.getGap("sub-1")).toBeNull();
  });
});

describe("review round 1: sender", () => {
  const deps = (store: Store, transport: ConstructorParameters<typeof Sender>[0]["transport"]) => {
    let now = NOW;
    return {
      clock: { advance: (s: number) => (now += s) },
      sender: new Sender({
        store,
        config,
        logger: createLogger({ sink: () => {} }),
        metrics: new Metrics(),
        now: () => now,
        onGone: () => {},
        transport,
        concurrency: 8,
        perHost: 2,
      }),
    };
  };
  const enqueue = (store: Store, sub: SubscriptionRow, kind: "event" | "coalesced" = "event") =>
    store.enqueue({
      sub_id: sub.id,
      endpoint_rev: sub.endpoint_rev,
      payload:
        kind === "event"
          ? JSON.stringify({
              v: 1,
              to: A,
              sub: sub.id,
              id: "a".repeat(64),
              kind: 1,
              category: "reply",
            })
          : null,
      kind,
      category: kind === "event" ? "reply" : null,
      ...(kind === "coalesced" ? { storm_class: "said" as const } : {}),
      ttl: 86400,
      urgency: "normal",
      deadline: NOW + 86400,
      next_at: NOW,
      created_at: NOW,
    });

  it("keeps the coalesced count through a failed send and later suppressions", async () => {
    const store = new Store(":memory:");
    const sub = subRow();
    store.insertSubscription(sub);
    store.putStorm(sub.id, "said", { window_start: NOW - 30, sent: 10, suppressed: 3 });
    enqueue(store, sub, "coalesced");
    const statuses = [500, 201];
    const { sender, clock } = deps(store, async () => ({ status: statuses.shift() ?? 201 }));
    sender.start();
    await new Promise((r) => setTimeout(r, 60));
    await sender.stop();
    const row = store.dueQueue(NOW + 86400, 10, [])[0];
    expect(JSON.parse(row?.payload ?? "{}")).toMatchObject({ count: 3 });
    expect(store.getStorm(sub.id, "said")?.suppressed).toBe(0);
    // New suppressions during the retry wait start a separate wake; the built one keeps 3.
    store.putStorm(sub.id, "said", { window_start: NOW - 30, sent: 10, suppressed: 2 });
    expect(store.hasCoalesced(sub.id, "said")).toBe(false);
    clock.advance(3600);
    sender.start();
    await new Promise((r) => setTimeout(r, 60));
    await sender.stop();
    expect(store.queueDepth()).toBe(0);
    expect(statuses).toHaveLength(0);
  });

  it("does not let one slow push host stall another", async () => {
    const store = new Store(":memory:");
    const slow = subRow({ id: "slow", endpoint: "https://web.push.apple.com/send/slow" });
    const fast = subRow({ id: "fast", endpoint: "https://bridge.example.org/v1/x" });
    store.insertSubscription(slow);
    store.insertSubscription(fast);
    for (let i = 0; i < 6; i++) {
      enqueue(store, slow);
    }
    enqueue(store, fast);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hosts: string[] = [];
    const { sender } = deps(store, async (endpoint) => {
      const host = new URL(endpoint).host;
      hosts.push(host);
      if (host === "web.push.apple.com") {
        await gate;
      }
      return { status: 201 };
    });
    sender.start();
    await new Promise((r) => setTimeout(r, 80));
    expect(hosts.filter((h) => h === "bridge.example.org")).toHaveLength(1);
    expect(sender.inFlightHosts().get("web.push.apple.com")).toBe(2);
    release();
    await new Promise((r) => setTimeout(r, 150));
    await sender.stop();
    expect(store.queueDepth()).toBe(0);
  });
});

describe("review round 1: http and config", () => {
  it("rate-limits IPv6 clients by /64 and IPv4-mapped as IPv4", () => {
    expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe(clientKey("2001:db8:1:2:ffff::1"));
    expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(clientKey("192.0.2.1")).toBe("192.0.2.1");
  });

  it("validates payload limits and requires a log salt", () => {
    const base = {
      origin: "https://push.example.com",
      secretKey: TEST_SECRET_KEYS.gateway,
      vapid: { ...vapid, subject: "mailto:admin@example.com" },
      attachedRelays: ["wss://relay.example.com"],
    };
    expect(() => makeConfig({ ...base, limits: { max_payload_bytes: 4080 } })).toThrow();
    expect(() => makeConfig({ ...base, limits: { max_payload_bytes: 255 } })).toThrow();
    const env = {
      GATEWAY_ORIGIN: "https://push.example.com",
      GATEWAY_SECRET_KEY: Buffer.from(TEST_SECRET_KEYS.gateway).toString("hex"),
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:admin@example.com",
      ATTACHED_RELAYS: "wss://relay.example.com",
    };
    expect(() => loadConfig(env)).toThrow(/LOG_SALT/);
    expect(() => loadConfig({ ...env, LOG_SALT: "short" })).toThrow(/LOG_SALT/);
    const ok = loadConfig({ ...env, LOG_SALT: "x".repeat(32), TRUST_PROXY: "1" });
    expect(ok.trustProxy).toBe(true);
  });
});

describe("review round 2: sender fairness", () => {
  it("delivers to a healthy host next to 150 due rows of a stalled host", async () => {
    const store = new Store(":memory:");
    const N = 150;
    for (let i = 0; i < N; i++) {
      store.insertSubscription(
        subRow({ id: `t${i}`, endpoint: `https://web.push.apple.com/send/t${i}` }),
      );
    }
    store.insertSubscription(subRow({ id: "good", endpoint: "https://bridge.example.org/v1/g" }));
    const enqueue = (id: string) =>
      store.enqueue({
        sub_id: id,
        endpoint_rev: 1,
        payload: JSON.stringify({
          v: 1,
          to: A,
          sub: id,
          id: "a".repeat(64),
          kind: 1,
          category: "reply",
        }),
        kind: "event",
        category: "reply",
        ttl: 86400,
        urgency: "high",
        deadline: NOW + 86400,
        next_at: NOW,
        created_at: NOW,
      });
    // The stalled host's rows are due first.
    for (let i = 0; i < N; i++) {
      enqueue(`t${i}`);
    }
    enqueue("good");
    let good = 0;
    let stalled = 0;
    const sender = new Sender({
      store,
      config,
      logger: createLogger({ sink: () => {} }),
      metrics: new Metrics(),
      now: () => NOW,
      onGone: () => {},
      // Defaults: 32 in flight, 4 per host.
      transport: (endpoint) => {
        if (endpoint.includes("bridge.example.org")) {
          good++;
          return Promise.resolve({ status: 201 });
        }
        stalled++;
        return new Promise(() => {});
      },
    });
    sender.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(good).toBe(1);
    expect(stalled).toBe(4);
    expect(sender.inFlightHosts().get("web.push.apple.com")).toBe(4);
    // Not awaited: the stalled sends never settle.
    void sender.stop();
  });

  it("leaves the gateway its time when a long queue takes long to look through", async () => {
    const store = new Store(":memory:");
    let looks = 0;
    store.dueQueueFair = () => {
      looks++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      return [];
    };
    const sender = new Sender({
      store,
      config,
      logger: createLogger({ sink: () => {} }),
      metrics: new Metrics(),
      now: () => NOW,
      onGone: () => {},
      transport: async () => ({ status: 201 }),
    });
    const began = performance.now();
    sender.start();
    // One registration after the other, each of which queues a push.
    for (let i = 0; i < 50; i++) {
      sender.kick();
      await new Promise((r) => setTimeout(r, 10));
    }
    await sender.stop();
    expect(looks).toBeGreaterThan(0);
    expect(looks * 30).toBeLessThan((performance.now() - began) / 3);
  });

  it("selects due rows round-robin across hosts, capped per host", () => {
    const store = new Store(":memory:");
    for (const [id, ep] of [
      ["a1", "https://a.example/1"],
      ["a2", "https://a.example/2"],
      ["b1", "https://b.example/1"],
      ["c1", "https://C.example:8443/1"],
    ]) {
      store.insertSubscription(subRow({ id: id as string, endpoint: ep as string }));
    }
    let n = 0;
    for (const id of ["a1", "a2", "a1", "a2", "a1", "b1", "c1"]) {
      store.enqueue({
        sub_id: id,
        endpoint_rev: 1,
        payload: "{}",
        kind: "event",
        category: "reply",
        ttl: 60,
        urgency: "high",
        deadline: NOW + 60,
        next_at: NOW + n++,
        created_at: NOW,
      });
    }
    const due = store.dueQueueFair(NOW + 100, 10, 2, [], []);
    expect(due.map((r) => r.host)).toEqual([
      "a.example",
      "b.example",
      "c.example:8443",
      "a.example",
    ]);
    expect(store.dueQueueFair(NOW + 100, 10, 2, [], ["a.example"]).map((r) => r.host)).toEqual([
      "b.example",
      "c.example:8443",
    ]);
    const first = due[0]?.id as number;
    expect(store.dueQueueFair(NOW + 100, 10, 1, [first], []).map((r) => r.sub_id)).toEqual([
      "a2",
      "b1",
      "c1",
    ]);
  });
});

describe("review round 3: per-host key", () => {
  it("keys endpoints by URL host: query, fragment and default port do not split a host", () => {
    const store = new Store(":memory:");
    const endpoints = [
      "https://push.example.net?token=1",
      "https://push.example.net?token=2",
      "https://PUSH.example.net:443/x",
      "https://push.example.net#frag",
      "https://push.example.net:8443/y",
    ];
    endpoints.forEach((endpoint, i) => {
      store.insertSubscription(subRow({ id: `s${i}`, endpoint }));
      store.enqueue({
        sub_id: `s${i}`,
        endpoint_rev: 1,
        payload: "{}",
        kind: "event",
        category: "reply",
        ttl: 60,
        urgency: "high",
        deadline: NOW + 60,
        next_at: NOW + i,
        created_at: NOW,
      });
    });
    // One host (cap 2) plus the explicit non-default port as a second host.
    const due = store.dueQueueFair(NOW + 100, 10, 2, [], []);
    expect(due.map((r) => r.host)).toEqual([
      "push.example.net",
      "push.example.net:8443",
      "push.example.net",
    ]);
    expect(
      store.dueQueueFair(NOW + 100, 10, 2, [], ["push.example.net"]).map((r) => r.sub_id),
    ).toEqual(["s4"]);
    // Replacing the endpoint moves the row to the new host.
    store.updateSubscription("s0", { endpoint: "https://other.example.org/z" });
    expect(store.dueQueueFair(NOW + 100, 10, 1, [], []).map((r) => r.host)).toEqual([
      "other.example.org",
      "push.example.net",
      "push.example.net:8443",
    ]);
  });
});
