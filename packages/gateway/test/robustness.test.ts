/**
 * Review round 1 regressions, end to end: lease refresh, half-open relay sockets, fully
 * AUTH-gated relays across restarts, per-connection checkpoints, anonymous lookups bound to
 * the anonymous socket.
 */
import { CATEGORY_KINDS, finalizeEvent, generateSecretKey, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { functionPolicy } from "../src/read-policy.ts";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";
import { relayPolicy } from "./support/relay.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

const reply = (createdAt = unixNow(), content = "hello", extra: string[][] = []) =>
  note(bob, [["p", A], ...extra], content, createdAt);

const pushes = (dev: string) => h.push.for(dev);

describe("leases", () => {
  it("a renewed subscription still delivers after its original expiry", async () => {
    let offset = 0;
    const now = () => unixNow() + offset;
    await h.start({}, { now });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { expires_at: now() + 7200 });
    await h.ready();
    const r = await h.bearer(sub.token, "POST", `/subscriptions/${sub.id}/renew`, {});
    expect(r.status).toBe(200);
    expect(r.body?.expires_at as number).toBeGreaterThan(now() + 86400);

    offset = 3 * 3600; // past the original lease
    await h.ready();
    const e = reply(now(), "after the old lease");
    h.relay.publish(e);
    const [p] = await waitFor(() => (pushes("phone").length ? pushes("phone") : undefined));
    expect(p?.id).toBe(e.id);
  });
});

describe("relay liveness", () => {
  it("detects a half-open relay socket: unhealthy, reconnects, then delivers again", async () => {
    await h.start({ timing: { probeIntervalSeconds: 1, reqTimeoutSeconds: 2 } });
    const dev = await h.push.device("phone");
    await h.subscribe(alice, dev);
    await h.ready();
    const before = h.relay.connections;
    h.relay.silent = true;
    await waitFor(() => !h.gateway.health().ok, 8000, "unhealthy");
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`);
    expect(res.status).toBe(503);
    await waitFor(() => h.relay.connections > before, 8000, "reconnect");
    h.relay.silent = false;
    await waitFor(() => h.gateway.health().ok, 15000, "healthy again");
    h.relay.publish(reply(unixNow(), "back"));
    await waitFor(() => pushes("phone").length > 0, 8000, "push");
  });
});

describe("fully AUTH-gated relay", () => {
  const kinds = [...new Set([...CATEGORY_KINDS.reply, ...CATEGORY_KINDS.mention])];

  it("is healthy, covers public kinds and catches up across a restart", async () => {
    h.relay.authRequiredForAll = true;
    const over = { privilegedPublicKinds: kinds };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, {
      preferences: { categories: ["reply", "mention"] },
    });
    await h.ready();
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body?.readiness).toEqual({ public: "ok", dm: "off" });

    h.relay.publish(reply(unixNow(), "live"));
    await waitFor(() => pushes("phone").length === 1, 8000, "live push");

    await h.gateway.stop();
    const missed = reply(unixNow(), "while the gateway was down");
    h.relay.store(missed);
    await sleep(1100);
    await h.start(over);
    await waitFor(
      () => pushes("phone").some((p) => p.id === missed.id),
      10000,
      "catch-up push after restart",
    );
    const after = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(after.body?.gap).toBeNull();
  });
});

describe("per-connection checkpoints", () => {
  it("a privileged outage longer than the margin does not lose restricted events", async () => {
    const over = {
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 1, probeIntervalSeconds: 1, reqTimeoutSeconds: 2 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    await h.subscribe(alice, dev);
    await h.ready();
    await sleep(1500);

    // The privileged connection cannot authenticate; the anonymous one keeps probing.
    h.relay.rejectAuth = true;
    h.relay.dropConnections();
    await sleep(2500);
    const restricted = reply(unixNow(), "members only", [["acl", A]]);
    h.relay.publish(restricted);
    await sleep(2500);
    expect(pushes("phone")).toHaveLength(0);

    h.relay.rejectAuth = false;
    h.relay.dropConnections();
    const [p] = await waitFor(
      () => (pushes("phone").length ? pushes("phone") : undefined),
      10000,
      "restricted push after the outage",
    );
    expect(p?.id).toBe(restricted.id);
    // Restricted to the recipient: never a preview.
    expect(p?.preview).toBeUndefined();
  });
});

describe("anonymous-read lookups", () => {
  it("ignore a matching answer that arrives on the privileged socket", async () => {
    await h.start({ privilegedPublicKinds: [1] });
    const dev = await h.push.device("phone");
    await h.subscribe(alice, dev);
    await h.ready();
    h.relay.misrouteLookups = true;
    const restricted = reply(unixNow(), "not public", [["acl", A]]);
    h.relay.publish(restricted);
    const [p] = await waitFor(() => (pushes("phone").length ? pushes("phone") : undefined));
    expect(p?.id).toBe(restricted.id);
    expect(p?.preview).toBeUndefined();
    expect(p?.from).toBeUndefined();
  });
});

describe("review round 2: privileged checkpoints and coverage", () => {
  const wrap = (content: string) =>
    finalizeEvent(
      { kind: 1059, created_at: unixNow(), tags: [["p", A]], content },
      generateSecretKey(),
    );

  it("a relay that never challenges (unverified) keeps DM checkpoints and catches up across a restart", async () => {
    h.relay.noChallenge = true;
    await h.start();
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await h.ready();
    const live = wrap("live");
    h.relay.publish(live);
    await waitFor(() => pushes("phone").some((p) => p.id === live.id), 8000, "live dm");
    await waitFor(
      () => h.gateway.store.getCheckpoint(sub.id, h.relay.url, "dm", "priv") !== undefined,
      8000,
      "dm checkpoint",
    );

    await h.gateway.stop();
    const missed = wrap("while down");
    h.relay.store(missed);
    await sleep(1100);
    await h.start();
    await waitFor(
      () => pushes("phone").some((p) => p.id === missed.id),
      10000,
      "dm caught up after restart",
    );
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body?.gap).toBeNull();
    const relays = diag.body?.relays as { state: Record<string, string> }[];
    expect(["caught-up", "unverified"]).toContain(relays[0]?.state.dm);
  });

  it("an EOSE while the AUTH challenge is outstanding is not coverage", async () => {
    h.relay.ignoreAuth = true;
    await h.start({ privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 1 } });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev);
    // The privileged REQs go out after the AUTH wait and reach EOSE unauthenticated.
    await waitFor(
      () => h.relay.reqs.some((r) => r.subId.startsWith(`pp:${sub.id}:`)),
      8000,
      "privileged REQ sent",
    );
    await sleep(2500);
    expect(h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "priv")).toBeUndefined();
    expect(h.gateway.health().ok).toBe(false);
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect((diag.body?.readiness as { public: string } | undefined)?.public).not.toBe("ok");
    const relays = diag.body?.relays as { state: Record<string, string> }[];
    expect(relays[0]?.state.public).toBe("subscribed");
  });

  it("an optional anonymous REQ on an AUTH-gated relay records no gap", async () => {
    const kinds = [...new Set([...CATEGORY_KINDS.reply, ...CATEGORY_KINDS.mention])];
    h.relay.authRequiredForAll = true;
    const over = {
      privilegedPublicKinds: kinds,
      timing: { marginSeconds: 1, probeIntervalSeconds: 1, reqTimeoutSeconds: 2 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, {
      preferences: { categories: ["reply", "mention"] },
    });
    await h.ready();
    await sleep(1600); // older than the margin
    await h.restart(over);
    await h.ready();
    h.relay.dropConnections();
    await sleep(500);
    await h.ready();
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body?.gap).toBeNull();
    expect(diag.body?.readiness).toMatchObject({ public: "ok" });
  });

  it("work queued for a REQ that was closed meanwhile does not advance its checkpoint", async () => {
    let offset = 0;
    const now = () => unixNow() + offset;
    const slowPolicy = functionPolicy(async (who, e) => {
      await sleep(400);
      return relayPolicy(who, e);
    }, 3000);
    await h.start(
      { privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 3600 } },
      { now, policy: slowPolicy },
    );
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev);
    await h.ready();
    const before = h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "priv");
    expect(before).toBeDefined();
    offset = 100;
    const restricted = reply(now(), "members only", [["acl", A]]);
    h.relay.publish(restricted);
    // The REQ is closed while the event waits on the read policy.
    expect(h.relay.closeSubs(`pp:${sub.id}`, "error: shutting down")).toBe(1);
    await waitFor(() => pushes("phone").some((p) => p.id === restricted.id), 8000, "push");
    expect(h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "priv")).toBe(before);
  });
});

describe("review round 3: retries, late AUTH, probes", () => {
  it("a late EOSE of an earlier attempt does not mark the retried REQ caught up", async () => {
    await h.start({ timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } });
    const dev = await h.push.device("phone");
    h.relay.holdReqs = (id) => id.startsWith("pa:");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["reply"] } });
    const attempts = () => h.relay.held.filter((x) => x.subId.startsWith(`pa:${sub.id}:`));
    // The first attempt times out and is retried on the same socket with a new wire id.
    await waitFor(() => attempts().length >= 2, 8000, "retried REQ");
    const [first, second] = attempts();
    expect(first?.subId).not.toBe(second?.subId);
    // The first attempt's EOSE arrives late.
    h.relay.releaseHeld((id) => id === first?.subId);
    await sleep(300);
    expect(h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "anon")).toBeUndefined();
    expect(h.gateway.health().ok).toBe(false);
    h.relay.holdReqs = undefined;
    h.relay.releaseHeld();
    await h.ready();
  });

  it("a challenge after REQs went out unauthenticated rolls back and replays restricted events", async () => {
    const over = {
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 1, probeIntervalSeconds: 1, reqTimeoutSeconds: 2 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    // Default categories: the test note (a `p` tag, no `e`) is a mention.
    const sub = await h.subscribe(alice, dev);
    await h.ready();
    const before = h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "priv");
    expect(before).toBeDefined();

    await h.gateway.stop();
    const restricted = reply(unixNow(), "members only", [["acl", A]]);
    h.relay.store(restricted);
    await sleep(2500); // an outage longer than the margin

    // Now the relay challenges only after the gateway's 2 s wait: the privileged REQs go out
    // unauthenticated first and get EOSE without the restricted event.
    h.relay.challengeDelayMs = 3000;
    await h.start(over);
    await waitFor(
      () => pushes("phone").some((p) => p.id === restricted.id),
      15000,
      "restricted event replayed after the late AUTH",
    );
  });

  it("a late challenge withdraws coverage recorded before it", async () => {
    h.relay.challengeDelayMs = 3000;
    h.relay.ignoreAuth = true;
    await h.start({ privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 1 } });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["reply"] } });
    // Unchallenged so far: the privileged REQ counts (unverified mode).
    await waitFor(() => h.gateway.health().ok, 8000, "covered before the challenge");
    await sleep(2000); // the challenge arrives and is never answered
    expect(h.gateway.health().ok).toBe(false);
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    const relays = diag.body?.relays as { state: Record<string, string> }[];
    expect(relays[0]?.state.public).toBe("subscribed");
  });

  it("an auth-required CLOSED answer to a probe keeps a gated relay connected", async () => {
    const kinds = [...new Set([...CATEGORY_KINDS.reply, ...CATEGORY_KINDS.mention])];
    h.relay.authRequiredForAll = true;
    await h.start({
      privilegedPublicKinds: kinds,
      timing: { probeIntervalSeconds: 1, reqTimeoutSeconds: 2 },
    });
    const dev = await h.push.device("phone");
    await h.subscribe(alice, dev, { preferences: { categories: ["reply", "mention"] } });
    await h.ready();
    const before = h.relay.connections;
    await sleep(6000);
    expect(h.relay.connections).toBe(before);
    expect(h.gateway.health().ok).toBe(true);
  });
});
