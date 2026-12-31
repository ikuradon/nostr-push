/**
 * REQ batching and chunking (plan 218): relay limits respected (C1), per-subscription
 * correctness of merged REQs (C2), privacy of merged filters and logs (C6).
 */
import { DatabaseSync } from "node:sqlite";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { functionPolicy } from "../src/read-policy.ts";
import {
  carries,
  closeWires,
  createHarness,
  type Harness,
  isWireOf,
  note,
  sleep,
  waitFor,
  wireReqs,
} from "./support/harness.ts";
import { relayPolicy } from "./support/relay.ts";

const { carol } = TEST_SECRET_KEYS;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

interface Sub {
  id: string;
  token: string;
  generation: number;
}
interface Diag {
  gap: { from: number; until: number } | null;
  readiness: Record<string, string>;
  relays: { state: Record<string, string> }[];
}

const users = (n: number) =>
  Array.from({ length: n }, () => {
    const sk = generateSecretKey();
    return { sk, pk: getPublicKey(sk) };
  });
const watcher = () => h.gateway.watchers[0] as NonNullable<Harness["gateway"]["watchers"][0]>;
const diag = async (sub: Sub): Promise<Diag> =>
  (await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`)).body as unknown as Diag;
const cp = (subId: string, group: "public" | "dm", conn: "anon" | "priv" | "priv-u" | "priv-b") =>
  h.gateway.store.getCheckpoint(subId, h.relay.url, group, conn);
const gap = (subId: string) => h.gateway.store.getGap(subId);
const mentionOf = (pks: string[], createdAt = unixNow(), content = "hello") =>
  note(
    carol,
    pks.map((p) => ["p", p]),
    content,
    createdAt,
  );
const dmTo = (pk: string) =>
  finalizeEvent({ kind: 4, created_at: unixNow(), tags: [["p", pk]], content: "dm" }, carol);
const wrapTo = (pk: string, createdAt = unixNow()) =>
  finalizeEvent(
    { kind: 1059, created_at: createdAt, tags: [["p", pk]], content: "wrap" },
    generateSecretKey(),
  );
const pushed = (dev: string, id: string) => h.push.for(dev).some((p) => p.id === id);
/** Wire REQs received since `from`, per connection. */
const wiresSince = (conn: "anon" | "priv", from = 0) =>
  h.relay.reqs.slice(from).filter((r) => isWireOf(r.subId, conn));

/** Rewrites stored checkpoints (the gateway must be stopped). */
const setCheckpoint = (subId: string, conn: string, value: number) => {
  const db = new DatabaseSync(h.dbPath);
  db.prepare("UPDATE checkpoints SET checkpoint = ? WHERE sub_id = ? AND conn = ?").run(
    value,
    subId,
    conn,
  );
  db.close();
};

describe("C1 relay limits", () => {
  it.each(["closed", "notice"] as const)(
    "12 subscriptions under a NIP-11 limit of 5 (enforced, %s refusals) are all covered and pushed",
    async (mode) => {
      h.relay.nip11 = { limitation: { max_subscriptions: 5 } };
      h.relay.maxSubs = 5;
      h.relay.subLimitMode = mode;
      await h.start({ privilegedPublicKinds: [1], timing: { reqTimeoutSeconds: 3 } });
      await waitFor(
        () => watcher().anon.ready && watcher().priv.state === "authenticated",
        8000,
        "connected",
      );
      // NIP-11 is fetched at start; subscribing does not wait for it.
      await waitFor(() => h.relay.nip11Requests.length > 0, 2000).catch(() => undefined);
      await sleep(200);
      const people = users(6);
      const subs: { sub: Sub; dev: string; pk: string }[] = [];
      for (const [i, u] of people.entries()) {
        for (const n of [0, 1]) {
          const dev = `d${i}-${n}`;
          const sub = await h.subscribe(u.sk, await h.push.device(dev), {
            preferences: { categories: ["mention", "dm"] },
          });
          subs.push({ sub, dev, pk: u.pk });
        }
      }
      expect(subs).toHaveLength(12);
      await waitFor(() => h.gateway.health().ok, 25000, "all 12 caught up");
      for (const { sub } of subs) {
        const d = await diag(sub);
        expect(d.relays[0]?.state.public).toBe("caught-up");
        expect(["quiet", "caught-up"]).toContain(d.relays[0]?.state.dm);
        expect(d.readiness).toEqual({ public: "ok", dm: "ok" });
      }
      // Live public and DM events reach every subscription (lookups queue under the limit).
      const pub = mentionOf(people.map((u) => u.pk));
      h.relay.publish(pub);
      const dms = people.map((u) => dmTo(u.pk));
      for (const e of dms) {
        h.relay.publish(e);
      }
      await waitFor(
        () =>
          subs.every(
            ({ dev, pk }) =>
              pushed(dev, pub.id) &&
              pushed(dev, (dms[people.findIndex((u) => u.pk === pk)] as NostrEvent).id),
          ),
        20000,
        "public and DM pushes for all 12",
      );
      expect(h.relay.peakSubs).toBeLessThanOrEqual(5);
      expect(watcher().planning().maxSubscriptions).toEqual({ anon: 5, priv: 5 });
      // C6: merged filters carry only kinds, #p and since; no pubkey in the logs.
      const wires = h.relay.reqs.filter(
        (r) => isWireOf(r.subId, "anon") || isWireOf(r.subId, "priv"),
      );
      expect(wires.some((r) => r.filters.some((f) => (f["#p"] as string[]).length > 1))).toBe(true);
      for (const r of wires) {
        for (const f of r.filters) {
          expect(Object.keys(f).sort()).toEqual(["#p", "kinds", "since"]);
        }
      }
      for (const u of people) {
        expect(h.logs.some((l) => l.includes(u.pk))).toBe(false);
      }
    },
  );

  it("anonymous-read lookups stay within the lookup budget and queued ones are answered", async () => {
    // max_subscriptions 5: L = min(4, 5 - 3) = 2, below the configured 4.
    h.relay.nip11 = { limitation: { max_subscriptions: 5 } };
    await h.start();
    await waitFor(() => watcher().planning().maxSubscriptions.anon === 5, 8000, "NIP-11");
    await waitFor(() => watcher().anon.ready, 8000, "anonymous socket");
    const stored = Array.from({ length: 10 }, (_, i) =>
      mentionOf([getPublicKey(carol)], unixNow(), `n${i}`),
    );
    for (const e of stored) {
      h.relay.store(e);
    }
    const results = await Promise.all([
      ...stored.map((e) => watcher().anonymousLookup(e.id)),
      watcher().anonymousLookup("00".repeat(32)),
    ]);
    expect(results.map((e) => e?.id)).toEqual([...stored.map((e) => e.id), undefined]);
    expect(h.relay.peakLookups).toBe(2);
    expect(watcher().planning().queuedLookups).toBe(0);
  });

  it("the default lookup budget is the configured concurrency", async () => {
    await h.start({ reqPlanning: { maxConcurrentLookups: 2 } });
    await waitFor(() => watcher().anon.ready, 8000, "anonymous socket");
    const stored = Array.from({ length: 6 }, (_, i) =>
      mentionOf([getPublicKey(carol)], unixNow(), `m${i}`),
    );
    for (const e of stored) {
      h.relay.store(e);
    }
    const results = await Promise.all(stored.map((e) => watcher().anonymousLookup(e.id)));
    expect(results.every(Boolean)).toBe(true);
    expect(h.relay.peakLookups).toBe(2);
  });

  it.each(["closed", "notice"] as const)(
    "learns an undeclared subscription limit (%s refusals) and converges",
    async (mode) => {
      h.relay.nip11 = {};
      h.relay.maxSubs = 4;
      h.relay.subLimitMode = mode;
      await h.start({
        timing: { probeIntervalSeconds: 1, reqTimeoutSeconds: 2 },
        // Two subscriptions per wire: six need three wires besides the probe.
        reqPlanning: { maxPubkeysPerFilter: 2, limits: { "*": { max_filters: 1 } } },
      });
      const people = users(6);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["dm"] },
          }),
        );
      }
      await waitFor(() => h.gateway.health().ok, 25000, "all covered");
      expect(h.relay.refusedReqs).toBeGreaterThan(0);
      const first = subs[0] as Sub;
      const before = cp(first.id, "dm", "priv") as number;
      const connections = h.relay.connections;
      const sent = h.relay.reqs.length;
      await sleep(3500);
      // Probes are answered: no reconnect; the quiet checkpoint advances; no REQ storm.
      expect(h.relay.connections).toBe(connections);
      expect(cp(first.id, "dm", "priv")).toBeGreaterThan(before);
      expect(h.gateway.health().ok).toBe(true);
      expect(h.relay.reqs.length - sent).toBeLessThan(15);
      expect(h.relay.reqs.length).toBeLessThan(80);
      for (const e of people.map((u) => wrapTo(u.pk))) {
        h.relay.publish(e);
      }
      await waitFor(() => people.every((_, i) => h.push.for(`d${i}`).length === 1), 8000, "live");
    },
  );

  it.each(["closed", "notice"] as const)(
    "converges after several wires are refused in one burst (%s refusals)",
    async (mode) => {
      h.relay.nip11 = {};
      h.relay.maxSubs = 4;
      h.relay.subLimitMode = mode;
      await h.start({
        timing: { probeIntervalSeconds: 3600, reqTimeoutSeconds: 2 },
        reqPlanning: {
          batchWindowMs: 600,
          maxPubkeysPerFilter: 4,
          limits: { "*": { max_filters: 1 } },
        },
      });
      await waitFor(() => watcher().priv.state === "authenticated", 8000, "authenticated");
      const people = users(12);
      const subs: Sub[] = [];
      // Three wires of one subscription each, then nine newcomers in one window: three wires,
      // two of them over the relay's limit.
      for (const [i, u] of people.slice(0, 3).entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["dm"] },
          }),
        );
        await waitFor(() => wiresSince("priv").length === i + 1, 8000, "own wire");
        await waitFor(() => h.gateway.health().ok, 8000, "covered");
      }
      subs.push(
        ...(await Promise.all(
          people.slice(3).map(async (u, i) =>
            h.subscribe(u.sk, await h.push.device(`d${i + 3}`), {
              preferences: { categories: ["dm"] },
            }),
          ),
        )),
      );
      await waitFor(() => h.gateway.health().ok, 25000, "all covered");
      expect(h.relay.refusedReqs).toBeGreaterThanOrEqual(2);
      expect(watcher().planning().maxSubscriptions.priv).toBeLessThan(20);
      expect(h.relay.reqs.length).toBeLessThan(40);
    },
  );

  it("a generic rate-limited CLOSED backs off and does not lower the limit", async () => {
    await h.start({ timing: { probeIntervalSeconds: 3600, reqTimeoutSeconds: 1 } });
    const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
    await h.subscribe(a.sk, await h.push.device("a"), { preferences: { categories: ["dm"] } });
    await h.subscribe(b.sk, await h.push.device("b"), { preferences: { categories: ["dm"] } });
    await h.ready();
    const sent = h.relay.reqs.length;
    expect(closeWires(h.relay, a.pk, "dm", "priv", "rate-limited: too many requests")).toBe(1);
    await sleep(400);
    expect(wireReqs(h.relay, a.pk, "dm", "priv", sent)).toHaveLength(0);
    await waitFor(() => wireReqs(h.relay, a.pk, "dm", "priv", sent).length > 0, 5000, "retry");
    expect(watcher().planning().maxSubscriptions.priv).toBe(20);
    await h.ready();
  });

  it("the first flush does not wait for a NIP-11 endpoint that hangs", async () => {
    h.relay.nip11DelayMs = -1;
    const [a] = users(1) as [{ sk: Uint8Array; pk: string }];
    await h.start({ reqPlanning: { relayInfoTimeoutMs: 1500 } });
    await h.subscribe(a.sk, await h.push.device("a"), { preferences: { categories: ["dm"] } });
    const t = Date.now();
    await h.ready();
    expect(Date.now() - t).toBeLessThan(1500);
    expect(h.relay.nip11Requests.length).toBeGreaterThan(0);
    await sleep(1700);
    // Timed out: built-in limits.
    expect(watcher().planning().maxSubscriptions.priv).toBe(20);
    expect(h.gateway.health().ok).toBe(true);
  });

  it("RELAY_NIP11=0 fetches nothing and keeps the built-in limits", async () => {
    await h.start({ reqPlanning: { nip11: false } });
    await waitFor(() => watcher().anon.ready, 8000, "anonymous socket");
    await sleep(300);
    expect(h.relay.nip11Requests).toHaveLength(0);
    expect(watcher().planning().maxSubscriptions).toEqual({ anon: 20, priv: 20 });
  });

  it("a NIP-11 limit that arrives later re-plans the open wires to it", async () => {
    const people = users(4);
    const over = {
      timing: { probeIntervalSeconds: 3600 },
      reqPlanning: { maxPubkeysPerFilter: 1, limits: { "*": { max_filters: 1 } } },
    };
    await h.start(over);
    const subs: Sub[] = [];
    for (const [i, u] of people.entries()) {
      subs.push(
        await h.subscribe(u.sk, await h.push.device(`d${i}`), {
          preferences: { categories: ["dm"] },
        }),
      );
    }
    await h.ready();
    // After a restart the relay declares 3 subscriptions and 2 filters, but answers slowly.
    h.relay.nip11 = { limitation: { max_subscriptions: 3, max_filters: 2 } };
    h.relay.nip11DelayMs = 1000;
    await h.restart(over);
    await waitFor(() => watcher().planning().wires.priv === 4, 8000, "four wires first");
    await waitFor(() => watcher().planning().maxSubscriptions.priv === 3, 8000, "NIP-11 applied");
    await waitFor(() => watcher().planning().wires.priv === 2, 8000, "re-planned to the budget");
    await waitFor(() => h.gateway.health().ok, 8000, "covered");
    for (const s of subs) {
      expect(gap(s.id)).toBeNull();
    }
  });
});

describe("C2 per-subscription correctness", () => {
  it("restart replays each member from its own checkpoint in one merged wire (local cutoff)", async () => {
    const over = { timing: { marginSeconds: 1, probeIntervalSeconds: 3600 } };
    await h.start(over);
    const { alice } = TEST_SECRET_KEYS;
    const A = getPublicKey(alice);
    const subA = await h.subscribe(alice, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const subB = await h.subscribe(alice, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const created = h.gateway.store.getSubscription(subA.id)?.created_at as number;
    await h.gateway.stop();
    await sleep(4200);
    // Between A's checkpoint and B's (at least three seconds apart, beyond the one-second
    // margin): A missed it; B's own REQ would never return it.
    const between = mentionOf([A], created + 1, "between");
    h.relay.store(between);
    const now = unixNow();
    setCheckpoint(subA.id, "anon", created);
    setCheckpoint(subB.id, "anon", now);
    const sent = h.relay.reqs.length;
    await h.start(over);
    await h.ready();
    await waitFor(() => pushed("a", between.id), 8000, "A's missed push");
    await sleep(300);
    expect(pushed("b", between.id)).toBe(false);
    expect(gap(subB.id)).toBeNull();
    expect(gap(subA.id)).toBeNull();
    // One merged anonymous wire carries both, from A's checkpoint less the margin.
    const anon = wireReqs(h.relay, A, "public", "anon", sent);
    expect(anon).toHaveLength(1);
    expect(anon[0]?.filters).toEqual([expect.objectContaining({ "#p": [A], since: created - 1 })]);
    expect(cp(subA.id, "public", "anon")).toBeGreaterThanOrEqual(now);
    expect(cp(subB.id, "public", "anon")).toBeGreaterThanOrEqual(now);
  });

  it("adding and removing subscriptions during live: one new wire, emptied wires closed, rebuild", async () => {
    await h.start({ timing: { probeIntervalSeconds: 1 } });
    const [a, b, c] = users(3) as { sk: Uint8Array; pk: string }[] as [
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
    ];
    const subA = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const sent = h.relay.reqs.length;
    const subB = await h.subscribe(b.sk, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const added = h.relay.reqs.slice(sent);
    expect(added.filter((r) => isWireOf(r.subId, "anon"))).toHaveLength(1);
    expect(added.some((r) => carries(r.filters, a.pk, "public"))).toBe(false);
    const both = mentionOf([a.pk, b.pk]);
    h.relay.publish(both);
    await waitFor(() => pushed("a", both.id) && pushed("b", both.id), 8000, "both live");
    // Removing A closes its emptied wire and never pushes to it again.
    expect((await h.bearer(subA.token, "DELETE", `/subscriptions/${subA.id}`)).status).toBe(204);
    await waitFor(
      () => !h.relay.openSubs().some((s) => s.subs.some((x) => carries(x.filters, a.pk, "public"))),
      8000,
      "A's wire closed",
    );
    const after = mentionOf([a.pk, b.pk], unixNow(), "after");
    h.relay.publish(after);
    await waitFor(() => pushed("b", after.id), 8000, "B still live");
    await sleep(200);
    expect(pushed("a", after.id)).toBe(false);
    // C joins B's wire after a restart (one merged wire), then B leaves: dead >= live, rebuilt.
    const subC = await h.subscribe(c.sk, await h.push.device("c"), {
      preferences: { categories: ["mention"] },
    });
    await h.restart({ timing: { probeIntervalSeconds: 1 } });
    await h.ready();
    const merged = () =>
      h.relay
        .openSubs()
        .some((s) =>
          s.subs.some(
            (x) => carries(x.filters, b.pk, "public") && carries(x.filters, c.pk, "public"),
          ),
        );
    await waitFor(merged, 8000, "B and C merged");
    expect((await h.bearer(subB.token, "DELETE", `/subscriptions/${subB.id}`)).status).toBe(204);
    await waitFor(
      () =>
        h.relay.openSubs().every((s) => s.subs.every((x) => !carries(x.filters, b.pk, "public"))) &&
        h.relay.openSubs().some((s) => s.subs.some((x) => carries(x.filters, c.pk, "public"))),
      8000,
      "C's wire rebuilt without B",
    );
    const last = mentionOf([b.pk, c.pk], unixNow(), "last");
    h.relay.publish(last);
    await waitFor(() => pushed("c", last.id), 8000, "C live");
    await sleep(200);
    expect(pushed("b", last.id)).toBe(false);
    expect(gap(subC.id)).toBeNull();
  });

  it("an EOSE advances only the members of its wire", async () => {
    await h.start({ timing: { probeIntervalSeconds: 3600 } });
    const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
    const subA = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const cpA = cp(subA.id, "public", "anon");
    h.relay.holdReqs = (id) => isWireOf(id, "anon");
    const subB = await h.subscribe(b.sk, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await waitFor(() => h.relay.held.length === 1, 8000, "B's wire held");
    expect((await diag(subA)).relays[0]?.state.public).toBe("caught-up");
    expect((await diag(subB)).relays[0]?.state.public).toBe("subscribed");
    expect(h.gateway.health().ok).toBe(false);
    await sleep(1100);
    h.relay.holdReqs = undefined;
    h.relay.releaseHeld();
    await h.ready();
    expect((await diag(subB)).relays[0]?.state.public).toBe("caught-up");
    expect(cp(subB.id, "public", "anon")).toBeDefined();
    expect(cp(subA.id, "public", "anon")).toBe(cpA);
  });

  describe("late AUTH with merged REQs", () => {
    it("a challenge after a merged privileged EOSE withdraws coverage of every member until the OK", async () => {
      await h.start({ privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 1 } });
      const people = users(3);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["mention", "dm"] },
          }),
        );
      }
      await h.restart({ privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 1 } });
      await h.ready();
      // One privileged wire per group carries all three.
      const priv = h.relay
        .openSubs()
        .flatMap((s) => s.subs)
        .filter((s) => isWireOf(s.subId, "priv"));
      expect(priv).toHaveLength(2);
      for (const u of people) {
        expect(
          priv.every((s) => carries(s.filters, u.pk, "dm") || carries(s.filters, u.pk, "public")),
        ).toBe(true);
      }
      await sleep(1100);
      const verified = subs.map((s) => cp(s.id, "dm", "priv") as number);
      h.relay.ignoreAuth = true;
      h.relay.rechallenge();
      await waitFor(() => !h.gateway.health().ok, 8000, "coverage withdrawn");
      for (const s of subs) {
        expect((await diag(s)).relays[0]?.state.dm).toBe("subscribed");
      }
      await sleep(2500); // probes: nothing advances while the challenge is pending
      subs.forEach((s, i) => {
        expect(cp(s.id, "dm", "priv")).toBe(verified[i]);
      });
      const sent = h.relay.reqs.length;
      const ids = new Set(priv.map((s) => s.subId));
      h.relay.ignoreAuth = false;
      h.relay.rechallenge();
      await waitFor(() => h.gateway.health().ok, 8000, "caught up after the OK");
      const resent = wiresSince("priv", sent);
      expect(resent.length).toBeGreaterThanOrEqual(2);
      expect(resent.every((r) => !ids.has(r.subId))).toBe(true);
      for (const u of people) {
        expect(resent.some((r) => carries(r.filters, u.pk, "dm"))).toBe(true);
      }
      subs.forEach((s, i) => {
        expect(cp(s.id, "dm", "priv")).toBeGreaterThan(verified[i] as number);
      });
    });

    it("a gift wrap withheld before a failed AUTH is a DM gap for each merged member", async () => {
      h.relay.rejectAuth = true;
      await h.start({ timing: { marginSeconds: 1, probeIntervalSeconds: 3600 } });
      const people = users(2);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["dm"] },
          }),
        );
      }
      await waitFor(() => subs.every((s) => cp(s.id, "dm", "priv-b")), 8000, "first baselines");
      const boundaries = subs.map((s) => cp(s.id, "dm", "priv-b") as number);
      await sleep(1500);
      for (const u of people) {
        h.relay.publish(wrapTo(u.pk));
      }
      await sleep(1000);
      const sent = h.relay.reqs.length;
      h.relay.rejectAuth = false;
      h.relay.dropConnections();
      await waitFor(() => subs.every((s) => cp(s.id, "dm", "priv")), 10000, "verified");
      // Re-sent merged after the reconnect.
      expect(
        wiresSince("priv", sent).some((r) => people.every((u) => carries(r.filters, u.pk, "dm"))),
      ).toBe(true);
      for (const [i, s] of subs.entries()) {
        const d = await diag(s);
        expect(d.gap?.from).toBe(boundaries[i]);
        expect(d.readiness.dm).not.toBe("ok");
      }
    });

    it("a challenge while REQs are buffered: they go out with the standing at flush time", async () => {
      await h.start({
        privilegedPublicKinds: [1],
        timing: { probeIntervalSeconds: 3600 },
        reqPlanning: { batchWindowMs: 800 },
      });
      await waitFor(() => watcher().priv.state === "authenticated", 8000, "authenticated");
      const [a] = users(1) as [{ sk: Uint8Array; pk: string }];
      h.relay.ignoreAuth = true;
      const sub = await h.subscribe(a.sk, await h.push.device("a"), {
        preferences: { categories: ["mention"] },
      });
      // Buffered; the relay challenges before the flush and holds the OK.
      expect(wireReqs(h.relay, a.pk, "public", "priv")).toHaveLength(0);
      h.relay.rechallenge();
      await waitFor(() => wireReqs(h.relay, a.pk, "public", "priv").length > 0, 8000, "flushed");
      await sleep(600);
      expect(cp(sub.id, "public", "priv")).toBeUndefined();
      expect((await diag(sub)).relays[0]?.state.public).toBe("subscribed");
      h.relay.ignoreAuth = false;
      h.relay.rechallenge();
      await h.ready();
      expect(cp(sub.id, "public", "priv")).toBeDefined();
    });

    it("an AUTH OK while a flush is pending makes one flush that re-sends every privileged member", async () => {
      const over = {
        privilegedPublicKinds: [1],
        timing: { probeIntervalSeconds: 3600 },
        reqPlanning: { batchWindowMs: 1500 },
      };
      await h.start(over);
      const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
      await h.subscribe(a.sk, await h.push.device("a"), {
        preferences: { categories: ["mention"] },
      });
      await waitFor(() => h.gateway.health().ok, 8000, "A covered");
      h.relay.ignoreAuth = true;
      h.relay.rechallenge();
      await waitFor(() => watcher().priv.authPending, 8000, "challenge pending");
      await h.subscribe(b.sk, await h.push.device("b"), {
        preferences: { categories: ["mention"] },
      });
      const sent = h.relay.reqs.length;
      // The OK arrives while B waits in the window.
      h.relay.ignoreAuth = false;
      h.relay.rechallenge();
      await waitFor(
        () => watcher().priv.state === "authenticated" && !watcher().priv.authPending,
        8000,
        "OK",
      );
      await waitFor(
        () => wireReqs(h.relay, b.pk, "public", "priv", sent).length > 0,
        8000,
        "flushed",
      );
      const resent = wiresSince("priv", sent);
      expect(resent.some((r) => carries(r.filters, a.pk, "public"))).toBe(true);
      expect(resent.some((r) => carries(r.filters, b.pk, "public"))).toBe(true);
      await sleep(1800); // past the window: no second flush for B
      expect(wireReqs(h.relay, b.pk, "public", "priv", sent)).toHaveLength(1);
      await h.ready();
    });
  });

  describe("moves create nothing", () => {
    it("compaction of DM members before their EOSE (first baseline) writes no gap and no new boundary", async () => {
      await h.start({
        timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
        // Privileged budget: two wires.
        reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 3 } } },
      });
      await waitFor(() => watcher().priv.state === "authenticated", 8000, "authenticated");
      h.relay.holdReqs = (id) => isWireOf(id, "priv");
      const people = users(3);
      const subs: Sub[] = [];
      for (const [i, u] of people.slice(0, 2).entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["dm"] },
          }),
        );
      }
      await waitFor(() => h.relay.held.length === 2, 8000, "two held wires");
      const boundaries = subs.map((s) => cp(s.id, "dm", "priv-b"));
      expect(boundaries.every((b) => b !== undefined)).toBe(true);
      await sleep(1500); // the boundaries are now older than the margin
      subs.push(
        await h.subscribe((people[2] as { sk: Uint8Array }).sk, await h.push.device("d2"), {
          preferences: { categories: ["dm"] },
        }),
      );
      // Compaction: the newcomer joins a retired wire's member in a new wire.
      await waitFor(() => h.relay.held.length >= 3, 8000, "compacted wire sent");
      expect(watcher().planning().wires.priv).toBe(2);
      for (const [i, s] of subs.slice(0, 2).entries()) {
        expect(gap(s.id)).toBeNull();
        expect(cp(s.id, "dm", "priv-b")).toBe(boundaries[i]);
      }
      h.relay.holdReqs = undefined;
      h.relay.releaseHeld();
      await h.ready();
      for (const s of subs) {
        expect(gap(s.id)).toBeNull();
      }
    });

    it("compaction of covered members writes no gap and keeps DM evidence (never-challenging relay)", async () => {
      h.relay.noChallenge = true;
      await h.start({
        timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
        reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 3 } } },
      });
      const people = users(3);
      const subs: Sub[] = [];
      for (const [i, u] of people.slice(0, 2).entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["dm"] },
          }),
        );
        await h.ready();
      }
      const live = wrapTo((people[0] as { pk: string }).pk);
      h.relay.publish(live);
      await waitFor(() => pushed("d0", live.id), 8000, "live DM");
      expect((await diag(subs[0] as Sub)).relays[0]?.state.dm).toBe("caught-up");
      await sleep(1500);
      const sent = h.relay.reqs.length;
      subs.push(
        await h.subscribe((people[2] as { sk: Uint8Array }).sk, await h.push.device("d2"), {
          preferences: { categories: ["dm"] },
        }),
      );
      await h.ready();
      // The first member was moved (re-sent from its checkpoint) into a merged wire.
      expect(
        wiresSince("priv", sent).some((r) =>
          carries(r.filters, (people[0] as { pk: string }).pk, "dm"),
        ),
      ).toBe(true);
      expect(watcher().planning().wires.priv).toBe(2);
      for (const s of subs) {
        expect(gap(s.id)).toBeNull();
      }
      expect((await diag(subs[0] as Sub)).relays[0]?.state.dm).toBe("caught-up");
    });

    it("a truncation split of DM members before their EOSE writes no gap and no new boundary", async () => {
      h.relay.ignoreUntil = true;
      h.relay.defaultLimit = 3;
      await h.start({
        timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
        reqPlanning: { batchWindowMs: 300, limits: { [h.relay.url]: { default_limit: 3 } } },
      });
      await waitFor(() => watcher().priv.state === "authenticated", 8000, "authenticated");
      const people = users(2);
      for (const u of people) {
        for (const k of [1, 2]) {
          h.relay.store(wrapTo(u.pk, unixNow() - k * 60));
        }
      }
      h.relay.holdReqs = (id) => isWireOf(id, "priv");
      const subs = await Promise.all(
        people.map(async (u, i) =>
          h.subscribe(u.sk, await h.push.device(`d${i}`), { preferences: { categories: ["dm"] } }),
        ),
      );
      await waitFor(() => h.relay.held.length === 1, 8000, "one merged wire held");
      const boundaries = subs.map((s) => cp(s.id, "dm", "priv-b"));
      await sleep(1500);
      h.relay.holdReqs = undefined;
      h.relay.releaseHeld();
      await h.ready();
      expect(
        h.gateway.metrics.get("nostr_push_req_truncated_total", {
          relay: h.relay.url,
          kind: "merged",
        }),
      ).toBe(1);
      for (const [i, s] of subs.entries()) {
        expect(gap(s.id)).toBeNull();
        expect(cp(s.id, "dm", "priv-b")).toBe(boundaries[i]);
      }
    });
  });

  it("an event for two subscriptions of one pubkey is pushed once to each, live and after a restart", async () => {
    await h.start({ timing: { probeIntervalSeconds: 3600 } });
    const { alice } = TEST_SECRET_KEYS;
    const A = getPublicKey(alice);
    const s1 = await h.subscribe(alice, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const s2 = await h.subscribe(alice, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const live = mentionOf([A], unixNow(), "live");
    h.relay.publish(live);
    await waitFor(() => pushed("a", live.id) && pushed("b", live.id), 8000, "live");
    // A PATCH re-sends s1 in a new wire while its old entry may still be on the open wire.
    const patched = await h.nip98(alice, "PATCH", `/subscriptions/${s1.id}`, {
      generation: s1.generation + 1,
      preferences: { categories: ["mention", "reply"] },
    });
    expect(patched.status).toBe(200);
    const again = mentionOf([A], unixNow(), "again");
    h.relay.publish(again);
    await waitFor(() => pushed("a", again.id) && pushed("b", again.id), 8000, "again");
    await h.gateway.stop();
    const missed = mentionOf([A], unixNow(), "missed");
    h.relay.store(missed);
    await sleep(1100);
    await h.start({ timing: { probeIntervalSeconds: 3600 } });
    await waitFor(() => pushed("a", missed.id) && pushed("b", missed.id), 8000, "replayed");
    await sleep(300);
    for (const dev of ["a", "b"]) {
      for (const e of [live, again, missed]) {
        expect(h.push.for(dev).filter((p) => p.id === e.id)).toHaveLength(1);
      }
    }
    expect(cp(s1.id, "public", "anon")).toBeDefined();
    expect(cp(s2.id, "public", "anon")).toBeDefined();
  });

  describe("truncation", () => {
    const setup = async (limit: "default" | "max", events: Record<number, number>) => {
      h.relay.ignoreUntil = true;
      if (limit === "default") {
        h.relay.defaultLimit = 3;
      } else {
        h.relay.maxLimit = 3;
      }
      const field = limit === "default" ? "default_limit" : "max_limit";
      const over = {
        timing: { probeIntervalSeconds: 3600 },
        reqPlanning: { limits: { [h.relay.url]: { [field]: 3 } } },
      };
      await h.start(over);
      const people = users(Object.keys(events).length);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["mention"] },
          }),
        );
      }
      await h.ready();
      await h.gateway.stop();
      const missed: NostrEvent[][] = people.map(() => []);
      for (const [i, u] of people.entries()) {
        for (let k = 0; k < (events[i] ?? 0); k++) {
          const e = mentionOf([u.pk], unixNow(), `missed ${k}`);
          missed[i]?.push(e);
          h.relay.store(e);
        }
      }
      await sleep(1100);
      const sent = h.relay.reqs.length;
      await h.start(over);
      return { people, subs, missed, sent };
    };
    const truncated = (kind: string) =>
      h.gateway.metrics.get("nostr_push_req_truncated_total", { relay: h.relay.url, kind });

    it("a merged replay at the cap (default_limit) is split and every member gets its events", async () => {
      const { people, missed, sent } = await setup("default", { 0: 2, 1: 2 });
      await waitFor(
        () => missed.every((es, i) => es.every((e) => pushed(`d${i}`, e.id))),
        10000,
        "all four",
      );
      await h.ready();
      expect(truncated("merged")).toBe(1);
      // The merged wire, then one wire per pubkey.
      const anon = wiresSince("anon", sent);
      expect(anon[0]?.filters[0]?.["#p"]).toHaveLength(2);
      for (const u of people) {
        expect(
          anon
            .slice(1)
            .some((r) => ((r.filters[0]?.["#p"] as string[] | undefined) ?? []).join() === u.pk),
        ).toBe(true);
      }
    });

    it("a single member over the cap (max_limit) behaves as before, with the metric", async () => {
      const { missed } = await setup("max", { 0: 4 });
      await waitFor(() => h.push.for("d0").length >= 3, 10000, "capped replay");
      await h.ready();
      await sleep(300);
      expect(h.push.for("d0").filter((p) => missed[0]?.some((e) => e.id === p.id))).toHaveLength(3);
      expect(truncated("single")).toBe(1);
      expect(truncated("merged")).toBe(0);
    });

    it("a split terminates when every half still truncates", async () => {
      const { sent } = await setup("max", { 0: 4, 1: 4 });
      await waitFor(
        () => h.push.for("d0").length >= 3 && h.push.for("d1").length >= 3,
        10000,
        "halves",
      );
      await h.ready();
      await sleep(500);
      expect(truncated("merged")).toBe(1);
      expect(truncated("single")).toBe(2);
      expect(wiresSince("anon", sent)).toHaveLength(3);
    });

    it("a lower result cap learned after a merged replay was covered reports its catch-up windows as gaps", async () => {
      const over = { timing: { probeIntervalSeconds: 3600 } };
      await h.start(over);
      const people = users(2);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["mention"] },
          }),
        );
      }
      await h.ready();
      const frozen = subs.map((s) => cp(s.id, "public", "anon") as number);
      await h.gateway.stop();
      for (const u of people) {
        for (const k of [0, 1]) {
          h.relay.store(mentionOf([u.pk], unixNow(), `missed ${k}`));
        }
      }
      await sleep(1100);
      // The relay declares a cap of 3 only after the merged replay (4 results) was covered.
      h.relay.nip11 = { limitation: { max_limit: 3 } };
      h.relay.nip11DelayMs = 2500;
      await h.start(over);
      await h.ready();
      for (const s of subs) {
        expect(gap(s.id)).toBeNull();
      }
      await waitFor(() => subs.every((s) => gap(s.id) !== null), 8000, "late gaps");
      subs.forEach((s, i) => {
        expect(gap(s.id)?.from).toBe(frozen[i]);
      });
      expect(truncated("merged")).toBe(0);
    });

    it("with no room to split, the merged wire covers with its catch-up windows as gaps", async () => {
      h.relay.ignoreUntil = true;
      h.relay.maxLimit = 3;
      // Anonymous budget: one wire.
      const over = {
        timing: { probeIntervalSeconds: 3600 },
        reqPlanning: { limits: { [h.relay.url]: { max_limit: 3, max_subscriptions: 3 } } },
      };
      await h.start(over);
      const people = users(2);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["mention"] },
          }),
        );
      }
      await h.ready();
      const frozen = subs.map((s) => cp(s.id, "public", "anon") as number);
      await h.gateway.stop();
      for (const u of people) {
        for (const k of [0, 1]) {
          h.relay.store(mentionOf([u.pk], unixNow(), `missed ${k}`));
        }
      }
      await sleep(1100);
      await h.start(over);
      await h.ready();
      expect(truncated("merged")).toBe(1);
      for (const [i, s] of subs.entries()) {
        const g = gap(s.id);
        expect(g?.from).toBe(frozen[i]);
      }
    });
  });

  describe("moves keep delivery", () => {
    it("a failed member (after EOSE) moved by a compaction still gets its deferred event", async () => {
      let failing = false;
      const policy = functionPolicy((who, e) => (failing ? "error" : relayPolicy(who, e)), 3000);
      await h.start(
        {
          privilegedPublicKinds: [1],
          timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 },
          reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 3 } } },
        },
        { policy },
      );
      const people = users(3);
      const [a] = people as [{ sk: Uint8Array; pk: string }];
      const subA = await h.subscribe(a.sk, await h.push.device("d0"), {
        preferences: { categories: ["mention"] },
      });
      await h.ready();
      failing = true;
      const restricted = note(carol, [["p", a.pk], ["-"], ["acl", a.pk]], "members only");
      h.relay.publish(restricted);
      // Deferred after EOSE: the member is failed (not caught up) and waits for its retry.
      await waitFor(
        async () => (await diag(subA)).relays[0]?.state.public === "subscribed",
        8000,
        "failed",
      );
      const sent = h.relay.reqs.length;
      // Two newcomers: the privileged budget (two wires) forces a compaction.
      for (const [i, u] of people.slice(1).entries()) {
        await h.subscribe(u.sk, await h.push.device(`d${i + 1}`), {
          preferences: { categories: ["mention"] },
        });
      }
      // A was moved into a merged wire with a newcomer.
      await waitFor(
        () =>
          wireReqs(h.relay, a.pk, "public", "priv", sent).some((r) =>
            people.slice(1).some((u) => carries(r.filters, u.pk, "public")),
          ),
        8000,
        "A compacted",
      );
      expect(watcher().planning().wires.priv).toBeLessThanOrEqual(2);
      failing = false;
      await waitFor(() => pushed("d0", restricted.id), 10000, "deferred event pushed");
      await h.ready();
    });

    it("a failed member before EOSE keeps receiving live events across a compaction and its retry fires", async () => {
      let failing = false;
      const policy = functionPolicy((who, e) => (failing ? "error" : relayPolicy(who, e)), 3000);
      await h.start(
        {
          privilegedPublicKinds: [1],
          timing: { reqTimeoutSeconds: 2, probeIntervalSeconds: 3600 },
          reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 3 } } },
        },
        { policy },
      );
      const people = users(3);
      const [a] = people as [{ sk: Uint8Array; pk: string }];
      const subA = await h.subscribe(a.sk, await h.push.device("d0"), {
        preferences: { categories: ["mention"] },
      });
      await h.ready();
      await h.gateway.stop();
      const restricted = note(carol, [["p", a.pk], ["-"], ["acl", a.pk]], "members only");
      h.relay.store(restricted);
      await sleep(1100);
      failing = true;
      h.relay.eoseDelayMs = 1500;
      await h.start(
        {
          privilegedPublicKinds: [1],
          timing: { reqTimeoutSeconds: 2, probeIntervalSeconds: 3600 },
          reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 3 } } },
        },
        { policy },
      );
      // The replay defers the restricted event before EOSE: the member is failed.
      await sleep(400);
      const sent = h.relay.reqs.length;
      for (const [i, u] of people.slice(1).entries()) {
        await h.subscribe(u.sk, await h.push.device(`d${i + 1}`), {
          preferences: { categories: ["mention"] },
        });
      }
      // Moved (carried over, still before its EOSE) into a merged wire with a newcomer.
      await waitFor(
        () =>
          wireReqs(h.relay, a.pk, "public", "priv", sent).some((r) =>
            people.slice(1).some((u) => carries(r.filters, u.pk, "public")),
          ),
        8000,
        "A compacted",
      );
      expect((await diag(subA)).relays[0]?.state.public).toBe("subscribed");
      h.relay.eoseDelayMs = 0;
      // Live and anonymously readable: delivered while the member is still failed.
      const live = mentionOf([a.pk], unixNow(), "live");
      h.relay.publish(live);
      await waitFor(() => pushed("d0", live.id), 8000, "live push");
      failing = false;
      await waitFor(() => pushed("d0", restricted.id), 10000, "retry pushed the deferred event");
      await h.ready();
      expect(gap(subA.id)).toBeNull();
    });
  });

  it("failure isolation: one member's deferred commit re-sends only that member; CLOSED and timeouts re-send all", async () => {
    let failFor: string | undefined;
    const policy = functionPolicy(
      (who, e) => (who === failFor ? "error" : relayPolicy(who, e)),
      3000,
    );
    await h.start(
      { privilegedPublicKinds: [1], timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } },
      { policy },
    );
    // Three members: one retried member leaves fewer dead entries than live ones (no rebuild).
    const [a, b, c] = users(3) as [
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
    ];
    const subA = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const subB = await h.subscribe(b.sk, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    const subC = await h.subscribe(c.sk, await h.push.device("c"), {
      preferences: { categories: ["mention"] },
    });
    const restarted = h.relay.reqs.length;
    await h.restart(
      { privilegedPublicKinds: [1], timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } },
      { policy },
    );
    await h.ready();
    const merged = () =>
      h.relay
        .openSubs()
        .flatMap((s) => s.subs)
        .filter(
          (s) =>
            isWireOf(s.subId, "priv") && [a, b, c].every((u) => carries(s.filters, u.pk, "public")),
        );
    expect(merged()).toHaveLength(1);
    failFor = a.pk;
    const sent = h.relay.reqs.length;
    const restricted = note(carol, [["p", a.pk], ["-"], ["acl", a.pk]], "members only");
    h.relay.publish(restricted);
    await waitFor(
      () => wireReqs(h.relay, a.pk, "public", "priv", sent).length > 0,
      8000,
      "A retried",
    );
    await sleep(300);
    expect(wireReqs(h.relay, b.pk, "public", "priv", sent)).toHaveLength(0);
    expect(wireReqs(h.relay, c.pk, "public", "priv", sent)).toHaveLength(0);
    expect((await diag(subB)).relays[0]?.state.public).toBe("caught-up");
    expect((await diag(subC)).relays[0]?.state.public).toBe("caught-up");
    failFor = undefined;
    await waitFor(() => pushed("a", restricted.id), 8000, "A's deferred event");
    await h.ready();
    // A non-auth CLOSED re-sends every member of the wire, with fresh ids and backoff.
    const before = h.relay.reqs.length;
    // Ids of this gateway instance (a restart starts its sequence afresh).
    const ids = new Set(h.relay.reqs.slice(restarted).map((r) => r.subId));
    expect(closeWires(h.relay, b.pk, "public", "priv", "error: restarting")).toBe(1);
    await waitFor(
      () => wireReqs(h.relay, b.pk, "public", "priv", before).length > 0,
      8000,
      "B re-sent",
    );
    await waitFor(
      () => wireReqs(h.relay, c.pk, "public", "priv", before).length > 0,
      8000,
      "C re-sent",
    );
    for (const u of [b, c]) {
      expect(
        wireReqs(h.relay, u.pk, "public", "priv", before).every((r) => !ids.has(r.subId)),
      ).toBe(true);
    }
    await h.ready();
    // No answer: every member is re-sent with a fresh id.
    const held = h.relay.reqs.length;
    h.relay.holdReqs = (id) => isWireOf(id, "priv");
    await h.nip98(a.sk, "PATCH", `/subscriptions/${subA.id}`, {
      generation: subA.generation + 1,
      preferences: { categories: ["mention", "reply"] },
    });
    await waitFor(
      () => wireReqs(h.relay, a.pk, "public", "priv", held).length >= 2,
      8000,
      "timed out and re-sent",
    );
    const attempts = wireReqs(h.relay, a.pk, "public", "priv", held);
    expect(new Set(attempts.map((r) => r.subId)).size).toBe(attempts.length);
    h.relay.holdReqs = undefined;
    h.relay.releaseHeld();
    await h.ready();
  });
});

describe("code review round 1", () => {
  const reactionTo = (pk: string, createdAt = unixNow()) =>
    finalizeEvent(
      {
        kind: 7,
        created_at: createdAt,
        tags: [
          ["p", pk],
          ["e", "1".repeat(64)],
        ],
        content: "+",
      },
      carol,
    );
  const truncated = (kind: string) =>
    h.gateway.metrics.get("nostr_push_req_truncated_total", { relay: h.relay.url, kind });

  it("B1: an unplaceable newcomer ahead of a placeable one causes no compaction churn and the placeable one is placed", async () => {
    // Anonymous budget: 3 less the probe and one lookup = one wire of one filter.
    await h.start({
      timing: { probeIntervalSeconds: 3600 },
      reqPlanning: { limits: { "*": { max_subscriptions: 3, max_filters: 1 } } },
    });
    const [a, y, z] = users(3) as { sk: Uint8Array; pk: string }[] as [
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
      { sk: Uint8Array; pk: string },
    ];
    await h.subscribe(a.sk, await h.push.device("a"), { preferences: { categories: ["mention"] } });
    await h.ready();
    // Y's kinds cannot share A's only filter; Z's can.
    await h.subscribe(y.sk, await h.push.device("y"), {
      preferences: { categories: ["reaction"] },
    });
    await h.subscribe(z.sk, await h.push.device("z"), { preferences: { categories: ["mention"] } });
    await waitFor(
      () => wireReqs(h.relay, z.pk, "public", "anon").length > 0,
      5000,
      "Z placed with A",
    );
    const zWire = wireReqs(h.relay, z.pk, "public", "anon")[0];
    expect(zWire && carries(zWire.filters, a.pk, "public")).toBe(true);
    const sent = wiresSince("anon").length;
    await sleep(2500);
    // Bounded: nothing more is sent while Y waits for room.
    expect(wiresSince("anon").length - sent).toBe(0);
    expect(wireReqs(h.relay, y.pk, "public", "anon")).toHaveLength(0);
    expect(watcher().planning().unplaced).toBe(1);
    expect(h.relay.peakSubs).toBeLessThanOrEqual(3);
    const e = mentionOf([a.pk, z.pk]);
    h.relay.publish(e);
    await waitFor(() => pushed("a", e.id) && pushed("z", e.id), 5000, "A and Z live");
  });

  it("M1: a NIP-11 cap that arrives while merged EOSE commits are queued reports the catch-up windows as gaps", async () => {
    let slow = false;
    const policy = functionPolicy(async (who, e) => {
      if (slow) {
        await sleep(700);
      }
      return relayPolicy(who, e);
    }, 3000);
    const cfg = { timing: { probeIntervalSeconds: 3600 }, privilegedPublicKinds: [1, 1111] };
    await h.start(cfg, { policy });
    const people = users(2);
    const subs: Sub[] = [];
    for (const [i, u] of people.entries()) {
      subs.push(
        await h.subscribe(u.sk, await h.push.device(`d${i}`), {
          preferences: { categories: ["mention"] },
        }),
      );
    }
    await h.ready();
    const frozen = subs.map((s) => cp(s.id, "public", "priv") as number);
    await h.gateway.stop();
    await sleep(1100);
    const t = unixNow();
    // Three restricted events each, newest alternating: a cap of 4 drops one of each.
    for (let k = 0; k < 3; k++) {
      for (const u of people) {
        h.relay.store(note(carol, [["p", u.pk], ["-"], ["acl", u.pk]], `x${k}`, t - k));
      }
    }
    slow = true;
    h.relay.ignoreUntil = true;
    h.relay.defaultLimit = 4;
    h.relay.nip11 = { limitation: { default_limit: 4 } };
    h.relay.nip11DelayMs = 400;
    await h.start(cfg, { policy });
    await waitFor(() => subs.every((s) => gap(s.id) !== null), 10000, "late gaps");
    subs.forEach((s, i) => {
      expect(gap(s.id)?.from).toBe(frozen[i]);
    });
  }, 20000);

  it("M2: a second truncation after a cap of one was learned splits in halves instead of a gap", async () => {
    const cfg = {
      timing: { probeIntervalSeconds: 3600, reqTimeoutSeconds: 1 },
      reqPlanning: {
        batchWindowMs: 300,
        maxConcurrentLookups: 1,
        // Anonymous budget: 8 less the probe and one lookup = six wires.
        limits: { "*": { max_subscriptions: 8, max_limit: 4 } },
      },
    };
    await h.start(cfg);
    const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
    await h.subscribe(a.sk, await h.push.device("a"), { preferences: { categories: ["mention"] } });
    await h.subscribe(b.sk, await h.push.device("b"), { preferences: { categories: ["mention"] } });
    await h.ready();
    await h.gateway.stop();
    // Of one second, here and below: with two, asking on with `until` gets what a cut answer left
    // out, and nothing is split.
    const before = unixNow();
    for (const u of [a, b]) {
      for (const k of [0, 1]) {
        h.relay.store(mentionOf([u.pk], before, `x${k}`));
      }
    }
    await sleep(1100);
    // The merged replay of A and B (4 results) truncates: a cap of one unit per wire is learned.
    await h.start(cfg);
    await h.ready();
    expect(truncated("merged")).toBe(1);
    const rest = users(6);
    const subs = await Promise.all(
      rest.map(async (u, i) =>
        h.subscribe(u.sk, await h.push.device(`r${i}`), {
          preferences: { categories: ["mention"] },
        }),
      ),
    );
    await h.ready();
    // Over the budget with the learned cap: the six newcomers share one wire.
    expect(watcher().planning().wires.anon).toBe(3);
    const later = unixNow();
    const missed = rest.map((u) => {
      const e = mentionOf([u.pk], later, "y");
      h.relay.store(e);
      return e;
    });
    const sent = h.relay.reqs.length;
    // Re-sent together (backoff), the six replay six results: truncated again.
    expect(closeWires(h.relay, rest[0]?.pk as string, "public", "anon", "error: restarting")).toBe(
      1,
    );
    await waitFor(() => truncated("merged") === 2, 8000, "second truncation");
    await h.ready();
    // Halves (two wires of three), not one wire each (no room) and not a gap.
    expect(wiresSince("anon", sent)).toHaveLength(3);
    expect(watcher().planning().wires.anon).toBe(4);
    for (const s of subs) {
      expect(gap(s.id)).toBeNull();
    }
    await waitFor(() => missed.every((e, i) => pushed(`r${i}`, e.id)), 5000, "every missed event");
  }, 30000);

  it("S2: an AUTH OK re-send is not cancelled when the re-sent members exceed a lowered budget", async () => {
    h.relay.nip11 = {};
    await h.start({
      timing: { probeIntervalSeconds: 3600 },
      reqPlanning: { maxPubkeysPerFilter: 1, limits: { "*": { max_filters: 1 } } },
    });
    const people = users(5);
    for (const [i, u] of people.slice(0, 4).entries()) {
      await h.subscribe(u.sk, await h.push.device(`d${i}`), {
        preferences: { categories: ["dm"] },
      });
    }
    await h.ready();
    expect(watcher().planning().wires.priv).toBe(4);
    // A challenge left unanswered: no privileged wire may move.
    h.relay.ignoreAuth = true;
    h.relay.rechallenge();
    await waitFor(() => watcher().priv.authPending, 5000, "AUTH pending");
    // A fifth wire is refused for the subscription count: the limit (4 open) is learned.
    h.relay.maxSubs = 4;
    const u5 = people[4] as { sk: Uint8Array; pk: string };
    await h.subscribe(u5.sk, await h.push.device("d4"), { preferences: { categories: ["dm"] } });
    await waitFor(() => watcher().planning().maxSubscriptions.priv === 4, 5000, "limit learned");
    expect(watcher().planning().wires.priv).toBe(4);
    // The AUTH's OK re-sends every member: three fit the budget (4 less the probe).
    h.relay.ignoreAuth = false;
    const sent = h.relay.reqs.length;
    h.relay.rechallenge();
    await waitFor(() => wiresSince("priv", sent).length >= 3, 5000, "members re-sent");
    await sleep(300);
    expect(wiresSince("priv", sent)).toHaveLength(3);
    expect(watcher().planning().wires.priv).toBe(3);
    expect(watcher().planning().unplaced).toBe(2);
  });

  it("S3: two subscriptions of one pubkey with different kinds are split apart when their REQ truncates", async () => {
    // A relay that caps each REQ (not each filter) at 3 results.
    h.relay.ignoreUntil = true;
    h.relay.reqLimit = 3;
    const over = {
      timing: { probeIntervalSeconds: 3600 },
      reqPlanning: { limits: { [h.relay.url]: { max_limit: 3 } } },
    };
    await h.start(over);
    const [u] = users(1) as [{ sk: Uint8Array; pk: string }];
    await h.subscribe(u.sk, await h.push.device("m"), { preferences: { categories: ["mention"] } });
    await h.subscribe(u.sk, await h.push.device("r"), {
      preferences: { categories: ["reaction"] },
    });
    await h.ready();
    await h.gateway.stop();
    // Dated after the checkpoints (the older of each pair one second before the newer).
    await sleep(2100);
    const t = unixNow();
    const mentions = [0, 1].map((k) => mentionOf([u.pk], t - k, `m${k}`));
    const reactions = [0, 1].map((k) => reactionTo(u.pk, t - k));
    for (const e of [...mentions, ...reactions]) {
      h.relay.store(e);
    }
    const sent = h.relay.reqs.length;
    await h.start(over);
    await h.ready();
    // One wire of two filters (one pubkey): two units, split into a wire each.
    expect(truncated("merged")).toBe(1);
    const anon = wiresSince("anon", sent);
    expect(anon[0]?.filters).toHaveLength(2);
    expect(anon.slice(1).map((r) => r.filters.length)).toEqual([1, 1]);
    await waitFor(
      () => mentions.every((e) => pushed("m", e.id)) && reactions.every((e) => pushed("r", e.id)),
      5000,
      "all four",
    );
  });

  it("S4: a deferred commit of a superseded attempt does not re-send the current one", async () => {
    let failFor: string | undefined;
    const policy = functionPolicy(async (who, e) => {
      if (who === failFor) {
        await sleep(800);
        return "error";
      }
      return relayPolicy(who, e);
    }, 3000);
    await h.start(
      { privilegedPublicKinds: [1], timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } },
      { policy },
    );
    const [a] = users(1) as [{ sk: Uint8Array; pk: string }];
    const sub = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    failFor = a.pk;
    h.relay.publish(note(carol, [["p", a.pk], ["-"], ["acl", a.pk]], "members only"));
    await sleep(200);
    // Replaced while the commit waits on the read policy.
    const sent = h.relay.reqs.length;
    await h.nip98(a.sk, "PATCH", `/subscriptions/${sub.id}`, {
      generation: sub.generation + 1,
      preferences: { categories: ["mention", "reply"] },
    });
    failFor = undefined;
    await waitFor(
      () => wireReqs(h.relay, a.pk, "public", "priv", sent).length === 1,
      5000,
      "re-sent by the PATCH",
    );
    // The old attempt's deferred commit (at ~800 ms) schedules no retry (1 s backoff).
    await sleep(2500);
    expect(wireReqs(h.relay, a.pk, "public", "priv", sent)).toHaveLength(1);
  });

  it("S5: a wire that breaks a late NIP-11 limit while it may not move is re-planned once it may", async () => {
    let slow = false;
    const policy = functionPolicy(async (who, e) => {
      if (slow) {
        await sleep(700);
      }
      return relayPolicy(who, e);
    }, 3000);
    const cfg = {
      timing: { probeIntervalSeconds: 3600 },
      privilegedPublicKinds: [1, 1111, 30023],
    };
    await h.start(cfg, { policy });
    const people = users(2);
    // Different kinds: two filters in one privileged wire.
    const cats = [["reply"], ["mention"]];
    for (const [i, u] of people.entries()) {
      await h.subscribe(u.sk, await h.push.device(`d${i}`), {
        preferences: { categories: cats[i] as string[] },
      });
    }
    await h.ready();
    await h.gateway.stop();
    await sleep(1100);
    for (const u of people) {
      h.relay.store(note(carol, [["p", u.pk], ["-"], ["acl", u.pk]], "x", unixNow()));
    }
    slow = true;
    h.relay.nip11 = { limitation: { max_filters: 1 } };
    h.relay.nip11DelayMs = 300;
    const sent = h.relay.reqs.length;
    await h.start(cfg, { policy });
    await waitFor(() => watcher().planning().wires.priv > 0, 5000, "privileged wire");
    const privOpen = () =>
      h.relay
        .openSubs()
        .flatMap((c) => c.subs)
        .filter((x) => isWireOf(x.subId, "priv"));
    await waitFor(
      () => privOpen().length === 2 && privOpen().every((x) => x.filters.length === 1),
      8000,
      "one filter per privileged wire",
    );
    expect(wiresSince("priv", sent).some((r) => r.filters.length === 2)).toBe(true);
    await h.ready();
  }, 20000);
});

describe("gate round", () => {
  const truncated = (kind: string) =>
    h.gateway.metrics.get("nostr_push_req_truncated_total", { relay: h.relay.url, kind });

  it("G1: a merged replay retired before a late NIP-11 cap still reports the survivor's window", async () => {
    await h.start();
    const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
    const subA = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const subB = await h.subscribe(b.sk, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const frozen = cp(subA.id, "public", "anon") as number;
    await h.gateway.stop();
    for (const u of [a, b]) {
      for (const k of [0, 1]) {
        h.relay.store(mentionOf([u.pk], unixNow(), `missed ${k}`));
      }
    }
    await sleep(1100);
    // The relay serves 3 of the 4 results and declares that cap only later.
    h.relay.ignoreUntil = true;
    h.relay.maxLimit = 3;
    h.relay.nip11 = { limitation: { max_limit: 3 } };
    h.relay.nip11DelayMs = 3000;
    await h.start();
    await h.ready();
    const sent = h.relay.reqs.length;
    // B is deleted after the merged EOSE: A's wire is rebuilt (retired) before NIP-11 arrives.
    expect((await h.bearer(subB.token, "DELETE", `/subscriptions/${subB.id}`)).status).toBe(204);
    await waitFor(
      () => wireReqs(h.relay, a.pk, "public", "anon", sent).length > 0,
      5000,
      "A's wire rebuilt",
    );
    expect(gap(subA.id)).toBeNull();
    await waitFor(() => gap(subA.id) !== null, 8000, "late gap for the survivor");
    expect(gap(subA.id)?.from).toBe(frozen);
    expect(gap(subB.id)).toBeNull();
  }, 20000);

  /** Two subscriptions restarted into one merged replay the relay cuts (3 of 4 results)
   * and whose cap it declares only by a NIP-11 answer 3 s later. */
  const lateCapReplay = async () => {
    await h.start();
    const [a, b] = users(2) as [{ sk: Uint8Array; pk: string }, { sk: Uint8Array; pk: string }];
    const subA = await h.subscribe(a.sk, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const subB = await h.subscribe(b.sk, await h.push.device("b"), {
      preferences: { categories: ["mention"] },
    });
    await h.ready();
    const frozenB = cp(subB.id, "public", "anon") as number;
    await h.gateway.stop();
    for (const u of [a, b]) {
      for (const k of [0, 1]) {
        h.relay.store(mentionOf([u.pk], unixNow(), `missed ${k}`));
      }
    }
    await sleep(1100);
    h.relay.ignoreUntil = true;
    h.relay.maxLimit = 3;
    h.relay.nip11 = { limitation: { max_limit: 3 } };
    h.relay.nip11DelayMs = 3000;
    const asked = h.relay.nip11Requests.length;
    await h.start();
    await h.ready();
    return { a, b, subA, subB, frozenB, asked };
  };

  it("G1: a survivor PATCHed after its merged replay was retired still gets the late window", async () => {
    const { b, subA, subB, frozenB } = await lateCapReplay();
    // A is deleted (B's wire is rebuilt), then B is replaced by a PATCH before NIP-11 answers.
    expect((await h.bearer(subA.token, "DELETE", `/subscriptions/${subA.id}`)).status).toBe(204);
    await sleep(300);
    await h.nip98(b.sk, "PATCH", `/subscriptions/${subB.id}`, {
      generation: subB.generation + 1,
      preferences: { categories: ["mention", "reply"] },
    });
    expect(gap(subB.id)).toBeNull();
    await waitFor(() => gap(subB.id) !== null, 8000, "late gap for the PATCHed survivor");
    expect(gap(subB.id)?.from).toBe(frozenB);
    expect(gap(subA.id)).toBeNull();
  }, 20000);

  it("G1: with every member of the retired replay deleted, the late cap writes nothing", async () => {
    const { subA, subB, asked } = await lateCapReplay();
    for (const s of [subA, subB]) {
      expect((await h.bearer(s.token, "DELETE", `/subscriptions/${s.id}`)).status).toBe(204);
    }
    await waitFor(() => h.relay.nip11Requests.length > asked, 5000, "NIP-11 asked");
    await sleep(3500);
    expect(gap(subA.id)).toBeNull();
    expect(gap(subB.id)).toBeNull();
    expect(h.gateway.health().ok).toBe(true);
  }, 20000);

  describe("G2: an optional anonymous REQ's truncation writes no gap", () => {
    /**
     * Two subscriptions whose public kinds the privileged REQ covers entirely, two events each
     * after their creation; the privileged checkpoints are moved past them (plus the margin),
     * so only the anonymous replay reaches the relay's cap of 3.
     */
    const setup = async (over: Parameters<Harness["start"]>[0]) => {
      await h.start(over);
      const people = users(2);
      const subs: Sub[] = [];
      for (const [i, u] of people.entries()) {
        subs.push(
          await h.subscribe(u.sk, await h.push.device(`d${i}`), {
            preferences: { categories: ["mention"] },
          }),
        );
      }
      await h.ready();
      const after = unixNow();
      await h.gateway.stop();
      for (const u of people) {
        for (const k of [1, 2]) {
          h.relay.store(mentionOf([u.pk], after + k, `missed ${k}`));
        }
      }
      // Past the events plus the margin (2 s).
      await sleep(5200);
      for (const s of subs) {
        setCheckpoint(s.id, "priv", unixNow());
      }
      h.relay.ignoreUntil = true;
      h.relay.maxLimit = 3;
      return subs;
    };
    const kinds = { privilegedPublicKinds: [1, 1111, 30023] };
    const timing = { probeIntervalSeconds: 3600, marginSeconds: 2 };

    it("with no room to split (budget fallback)", async () => {
      const over = {
        ...kinds,
        timing,
        // Anonymous budget: one wire.
        reqPlanning: { limits: { [h.relay.url]: { max_limit: 3, max_subscriptions: 3 } } },
      };
      const subs = await setup(over);
      await h.start(over);
      await h.ready();
      await sleep(300);
      expect(truncated("merged")).toBe(1);
      for (const s of subs) {
        expect(gap(s.id)).toBeNull();
      }
    });

    it("with the cap declared by a late NIP-11", async () => {
      const over = { ...kinds, timing };
      const subs = await setup(over);
      h.relay.nip11 = { limitation: { max_limit: 3 } };
      h.relay.nip11DelayMs = 1500;
      const asked = h.relay.nip11Requests.length;
      await h.start(over);
      await h.ready();
      await waitFor(() => h.relay.nip11Requests.length > asked, 5000, "NIP-11 asked");
      await sleep(2500);
      expect(truncated("merged")).toBe(0);
      for (const s of subs) {
        expect(gap(s.id)).toBeNull();
      }
    });
  });
});
