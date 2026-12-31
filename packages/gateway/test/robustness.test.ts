/**
 * Review round 1 regressions, end to end: lease refresh, half-open relay sockets, fully
 * AUTH-gated relays across restarts, per-connection checkpoints, anonymous lookups bound to
 * the anonymous socket.
 */
import { DatabaseSync } from "node:sqlite";
import { CATEGORY_KINDS, finalizeEvent, generateSecretKey, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { functionPolicy } from "../src/read-policy.ts";
import {
  closeWires,
  createHarness,
  type Harness,
  isWireOf,
  note,
  sleep,
  waitFor,
  wireReqs,
} from "./support/harness.ts";
import { relayPolicy, TestRelay } from "./support/relay.ts";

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

it("a relay that was down since the registration comes back while another is away: no gap", async () => {
  const late = new TestRelay();
  await late.start();
  try {
    late.privilegedReaders.add(TEST_PUBKEYS.gateway);
    late.refuse = { status: 503 };
    await h.start({ attachedRelays: [h.relay.url, late.url] });
    const sub = await h.subscribe(alice, await h.push.device("phone"), {
      preferences: { categories: ["mention", "dm"] },
    });
    const at = async (url: string) => {
      const { body } = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
      const { gap, relays } = body as { gap: unknown; relays: Record<string, unknown>[] };
      return { gap, state: relays.find((r) => r.url === url)?.state as Record<string, string> };
    };
    await waitFor(async () => (await at(h.relay.url)).state.dm === "quiet");
    h.relay.refuse = { status: 503 };
    h.relay.dropConnections();
    late.store(note(generateSecretKey(), [["p", A]], "sealed", unixNow() - 1000, 1059));
    late.refuse = undefined;
    await waitFor(async () => (await at(late.url)).state.dm === "caught-up", 15000);
    expect((await at(late.url)).gap).toBeNull();
  } finally {
    await late.stop();
  }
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
      () => h.gateway.store.getCheckpoint(sub.id, h.relay.url, "dm", "priv-u") !== undefined,
      8000,
      "dm checkpoint",
    );
    // Unverified coverage never stands in for verified coverage.
    expect(h.gateway.store.getCheckpoint(sub.id, h.relay.url, "dm", "priv")).toBeUndefined();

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
    // The privileged REQs go out at once and reach EOSE unauthenticated.
    await waitFor(
      () => wireReqs(h.relay, A, "public", "priv").length > 0,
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
    expect(closeWires(h.relay, A, "public", "priv", "error: shutting down")).toBe(1);
    await waitFor(() => pushes("phone").some((p) => p.id === restricted.id), 8000, "push");
    expect(h.gateway.store.getCheckpoint(sub.id, h.relay.url, "public", "priv")).toBe(before);
  });
});

describe("review round 3: retries, late AUTH, probes", () => {
  it("a late EOSE of an earlier attempt does not mark the retried REQ caught up", async () => {
    await h.start({ timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } });
    const dev = await h.push.device("phone");
    h.relay.holdReqs = (id) => isWireOf(id, "anon");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["reply"] } });
    // Every anonymous wire carries alice's public REQ (the only subscription).
    const attempts = () => h.relay.held.filter((x) => isWireOf(x.subId, "anon"));
    // The first attempt times out and is retried on the same socket with a new wire id.
    await waitFor(() => attempts().length >= 2, 8000, "retried REQ");
    expect(wireReqs(h.relay, A, "public", "anon").length).toBeGreaterThanOrEqual(2);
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

    // Now the relay challenges only after the privileged REQs went out unauthenticated and
    // got EOSE without the restricted event.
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
    // The challenge arrives and is never answered.
    await waitFor(() => !h.gateway.health().ok, 8000, "coverage withdrawn");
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

describe("review round 4: AUTH at any time (as in rx-nostr)", () => {
  const dm = (content: string) =>
    finalizeEvent({ kind: 4, created_at: unixNow(), tags: [["p", A]], content }, bob);
  const cp = (subId: string, group: "public" | "dm", conn: "priv" | "priv-u" | "priv-b") =>
    h.gateway.store.getCheckpoint(subId, h.relay.url, group, conn);

  it("a fresh subscription gets restricted events from between its first EOSE and a late AUTH", async () => {
    h.relay.challengeDelayMs = 5000;
    await h.start({
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
    });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["mention", "dm"] } });
    // The first REQs reached EOSE unauthenticated (unverified coverage).
    await waitFor(() => h.gateway.health().ok, 8000, "unverified coverage");
    const boundary = cp(sub.id, "public", "priv-b");
    const early = cp(sub.id, "public", "priv");
    await sleep(1100);
    // Restricted: not served live to the unauthenticated socket.
    const mention = reply(unixNow(), "members only", [["acl", A]]);
    const direct = dm("hello");
    h.relay.publish(mention);
    h.relay.publish(direct);
    for (const e of [mention, direct]) {
      await waitFor(
        () => pushes("phone").some((p) => p.id === e.id),
        10000,
        "restricted event caught up from the first baseline after AUTH",
      );
    }
    await waitFor(() => cp(sub.id, "dm", "priv") !== undefined, 8000, "verified checkpoint");
    // Nothing verified before the AUTH; the boundary is kept as first recorded.
    expect(early).toBeUndefined();
    // Gift wraps withheld since the boundary cannot be told from older ones: a DM gap.
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect((diag.body?.gap as { from: number } | null)?.from).toBe(cp(sub.id, "dm", "priv-b"));
    expect(boundary).toBeDefined();
    expect(cp(sub.id, "public", "priv-b")).toBe(boundary);
  });

  it("a reconnect before the challenge keeps the verified recovery point", async () => {
    const over = {
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev);
    await h.ready();
    const verified = cp(sub.id, "public", "priv");
    expect(verified).toBeDefined();

    await h.gateway.stop();
    const restricted = reply(unixNow(), "members only", [["acl", A]]);
    h.relay.store(restricted);
    await sleep(2500); // older than the margin
    // The next socket gets no challenge before its EOSE, and then drops.
    h.relay.challengeDelayMs = 60000;
    await h.start(over);
    await waitFor(() => cp(sub.id, "public", "priv-u") !== undefined, 8000, "unverified EOSE");
    expect(cp(sub.id, "public", "priv")).toBe(verified);
    h.relay.challengeDelayMs = 0;
    h.relay.dropConnections();
    await waitFor(
      () => pushes("phone").some((p) => p.id === restricted.id),
      15000,
      "restricted event replayed from the verified checkpoint",
    );
  });

  it("a second challenge keeps the gateway not caught up until its OK", async () => {
    await h.start({
      privilegedPublicKinds: [1],
      timing: { probeIntervalSeconds: 1, reqTimeoutSeconds: 1 },
    });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev);
    await h.ready();
    await sleep(1100);
    const verified = cp(sub.id, "public", "priv");
    expect(verified).toBeDefined();
    // The relay challenges again and holds the OK.
    h.relay.ignoreAuth = true;
    h.relay.rechallenge();
    await waitFor(() => !h.gateway.health().ok, 8000, "coverage withdrawn");
    // A REQ answered meanwhile (here a retry after a CLOSED) proves nothing.
    const sent = h.relay.reqs.length;
    expect(closeWires(h.relay, A, "public", "priv", "error: restarting")).toBe(1);
    await waitFor(
      () => wireReqs(h.relay, A, "public", "priv", sent).length > 0,
      8000,
      "retried REQ",
    );
    await sleep(2500); // its EOSE, and probes
    expect(cp(sub.id, "public", "priv")).toBe(verified);
    expect(h.gateway.health().ok).toBe(false);
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    const relays = diag.body?.relays as { state: Record<string, string> }[];
    expect(relays[0]?.state.public).toBe("subscribed");
    // The relay answers a new challenge: REQs are re-sent and catch up.
    h.relay.ignoreAuth = false;
    h.relay.rechallenge();
    await waitFor(() => h.gateway.health().ok, 8000, "caught up after the OK");
    expect(cp(sub.id, "public", "priv")).toBeGreaterThan(verified as number);
  });

  it("a late challenge after deletion writes no checkpoint for the deleted subscription", async () => {
    const over = { privilegedPublicKinds: [1], timing: { probeIntervalSeconds: 3600 } };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["mention", "dm"] } });
    await h.ready();
    expect(cp(sub.id, "dm", "priv")).toBeDefined();
    // After a restart the relay challenges only after the REQs reached EOSE.
    await h.gateway.stop();
    h.relay.challengeDelayMs = 2500;
    await h.start(over);
    await waitFor(() => h.gateway.health().ok, 8000, "unverified coverage");
    const rows = () => h.gateway.store.allCheckpoints().filter((c) => c.sub_id === sub.id);
    expect(rows().length).toBeGreaterThan(0);
    expect((await h.bearer(sub.token, "DELETE", `/subscriptions/${sub.id}`)).status).toBe(204);
    expect(rows()).toHaveLength(0);
    await waitFor(() => h.gateway.watchers[0]?.priv.state === "authenticated", 8000, "late AUTH");
    await sleep(300);
    expect(rows()).toHaveLength(0);
  });

  it("a policy error before EOSE retries on the backoff, not on the REQ timeout", async () => {
    let failing = false;
    const policy = functionPolicy((who, e) => (failing ? "error" : relayPolicy(who, e)), 3000);
    await h.start(
      { privilegedPublicKinds: [1], timing: { reqTimeoutSeconds: 1, probeIntervalSeconds: 3600 } },
      { policy },
    );
    const dev = await h.push.device("phone");
    await h.subscribe(alice, dev);
    await h.ready();
    // Protected (no anonymous lookup) and restricted: only the read policy can decide.
    h.relay.store(reply(unixNow(), "members only", [["-"], ["acl", A]]));
    failing = true;
    h.relay.eoseDelayMs = 60000;
    const sent = h.relay.reqs.length;
    const attempts = () => wireReqs(h.relay, A, "public", "priv", sent).length;
    expect(closeWires(h.relay, A, "public", "priv", "error: restarting")).toBe(1);
    // Backoff after the CLOSED: 1 s, then 2 s after the policy error, then 4 s. The REQ
    // timeout (1 s) would re-send every second.
    await waitFor(() => attempts() >= 1, 8000, "first retry");
    await sleep(3500);
    expect(attempts()).toBeLessThanOrEqual(2);
  });
});

describe("late AUTH edges (issues #5, #6)", () => {
  const wrap = (content: string) =>
    finalizeEvent(
      { kind: 1059, created_at: unixNow(), tags: [["p", A]], content },
      generateSecretKey(),
    );
  const cp = (subId: string, group: "public" | "dm", conn: "priv" | "priv-u" | "priv-b") =>
    h.gateway.store.getCheckpoint(subId, h.relay.url, group, conn);
  const diagnostics = async (sub: { id: string; token: string }) => {
    const d = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    return d.body as {
      gap: { from: number; until: number } | null;
      readiness: Record<string, string>;
      relays: { state: Record<string, string> }[];
    };
  };

  it("a gift wrap withheld before a failed AUTH is reported as a DM gap after the later AUTH", async () => {
    // Neither `priv` nor `priv-u` is ever written before the AUTH succeeds.
    h.relay.rejectAuth = true;
    await h.start({ timing: { marginSeconds: 1, probeIntervalSeconds: 3600 } });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await waitFor(() => cp(sub.id, "dm", "priv-b"), 8000, "first baseline");
    const boundary = cp(sub.id, "dm", "priv-b") as number;
    await sleep(1500);
    h.relay.publish(wrap("withheld"));
    await sleep(1500);
    expect(cp(sub.id, "dm", "priv-u")).toBeUndefined();
    h.relay.rejectAuth = false;
    h.relay.dropConnections();
    await waitFor(() => cp(sub.id, "dm", "priv"), 10000, "verified checkpoint");
    // The wrap cannot be told from older ones: no push, but the window is reported.
    const d = await diagnostics(sub);
    expect(d.gap?.from).toBe(boundary);
    expect(d.readiness.dm).not.toBe("ok");
  });

  it("a gift wrap withheld after an unverified EOSE is a DM gap even within the margin", async () => {
    // Default margin (an hour): the boundary is seconds old when the late AUTH replays it.
    h.relay.challengeDelayMs = 2500;
    await h.start({ timing: { probeIntervalSeconds: 3600 } });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await waitFor(() => cp(sub.id, "dm", "priv-u"), 8000, "unverified EOSE");
    const boundary = cp(sub.id, "dm", "priv-b") as number;
    // Withheld from the unauthenticated socket.
    const withheld = finalizeEvent(
      { kind: 1059, created_at: unixNow() - 3600, tags: [["p", A]], content: "withheld" },
      generateSecretKey(),
    );
    h.relay.publish(withheld);
    await waitFor(() => cp(sub.id, "dm", "priv"), 10000, "verified checkpoint");
    expect(pushes("phone").some((p) => p.id === withheld.id)).toBe(false);
    const d = await diagnostics(sub);
    expect(d.gap?.from).toBe(boundary);
    expect(d.readiness.dm).not.toBe("ok");
  });

  it("the boundary replay keeps the margin for a restricted event dated just before it", async () => {
    h.relay.challengeDelayMs = 60000;
    const over = {
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 5, probeIntervalSeconds: 3600 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await waitFor(() => h.gateway.health().ok, 8000, "unverified coverage");
    await sleep(2100);
    // A REQ added later gets a later boundary than the subscription's creation.
    const patched = await h.nip98(alice, "PATCH", `/subscriptions/${sub.id}`, {
      generation: sub.generation + 1,
      preferences: { categories: ["dm", "mention"] },
    });
    expect(patched.status).toBe(200);
    await waitFor(() => cp(sub.id, "public", "priv-b"), 8000, "public boundary");
    const boundary = cp(sub.id, "public", "priv-b") as number;
    // Dated just before the boundary, published during the late-AUTH window (not served to
    // the unauthenticated socket).
    const restricted = reply(boundary - 1, "members only", [["acl", A]]);
    h.relay.publish(restricted);
    h.relay.challengeDelayMs = 0;
    h.relay.dropConnections();
    await waitFor(
      () => pushes("phone").some((p) => p.id === restricted.id),
      10000,
      "restricted event within the margin replayed",
    );
  });

  it("a challenge repeated with every refused REQ (khatru) is answered once", async () => {
    h.relay.authRequiredForAll = true;
    h.relay.challengePerReq = true;
    const kinds = [...new Set([...CATEGORY_KINDS.reply, ...CATEGORY_KINDS.mention])];
    await h.start({ privilegedPublicKinds: kinds, timing: { probeIntervalSeconds: 3600 } });
    for (const name of ["a", "b", "c"]) {
      const dev = await h.push.device(name);
      await h.subscribe(alice, dev, { preferences: { categories: ["reply", "mention", "dm"] } });
    }
    await h.ready();
    // Reconnect: six privileged REQs go out before the AUTH and are all refused.
    h.relay.auths = 0;
    h.relay.dropConnections();
    await waitFor(() => h.relay.auths > 0, 8000, "AUTH after reconnect");
    await h.ready();
    await sleep(300);
    expect(h.relay.auths).toBe(1);
  });

  it("a DM delivered before a failed re-challenge does not hide auth-required", async () => {
    await h.start({ timing: { probeIntervalSeconds: 3600 } });
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await h.ready();
    const live = wrap("before");
    h.relay.publish(live);
    await waitFor(() => pushes("phone").some((p) => p.id === live.id), 8000, "live dm");
    h.relay.rejectAuth = true;
    h.relay.rechallenge();
    await waitFor(() => h.gateway.watchers[0]?.priv.state === "auth-failed", 8000, "AUTH refused");
    expect((await diagnostics(sub)).relays[0]?.state.dm).toBe("auth-required");
  });

  it("cursor lag on a challenging relay ignores newer unverified coverage", async () => {
    const over = { timing: { probeIntervalSeconds: 3600 } };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm"] } });
    await h.ready();
    const verified = cp(sub.id, "dm", "priv") as number;
    expect(verified).toBeDefined();
    await h.gateway.stop();
    await sleep(3100);
    // The next socket reaches EOSE unchallenged (newer unverified coverage), then challenges
    // and never gets an answer: the authenticated replay would start from `priv`.
    h.relay.challengeDelayMs = 60000;
    await h.start(over);
    await waitFor(() => cp(sub.id, "dm", "priv-u"), 8000, "unverified EOSE");
    h.relay.ignoreAuth = true;
    h.relay.rechallenge();
    await waitFor(() => h.gateway.watchers[0]?.priv.challenged, 8000, "challenged");
    const lag = Number(
      /^nostr_push_cursor_lag_seconds (\d+)$/m.exec(h.gateway.metricsText())?.[1] ?? "-1",
    );
    expect(lag).toBeGreaterThanOrEqual(3);
  });

  it("an upgraded legacy privileged checkpoint is not trusted as verified", async () => {
    const over = {
      privilegedPublicKinds: [1],
      timing: { marginSeconds: 1, probeIntervalSeconds: 3600 },
    };
    await h.start(over);
    const dev = await h.push.device("phone");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["mention"] } });
    await h.ready();
    const created = h.gateway.store.getSubscription(sub.id)?.created_at as number;
    await h.gateway.stop();
    // A restricted mention the relay withheld from an unchallenged socket, under a legacy
    // `priv` row (schema 2) claiming coverage well past it.
    const restricted = reply(created + 1, "members only", [["acl", A]]);
    h.relay.store(restricted);
    await sleep(3100);
    const db = new DatabaseSync(h.dbPath);
    db.prepare("DELETE FROM checkpoints WHERE sub_id = ? AND conn LIKE 'priv%'").run(sub.id);
    db.prepare(
      "INSERT INTO checkpoints (sub_id, relay, grp, conn, checkpoint) VALUES (?, ?, 'public', 'priv', ?)",
    ).run(sub.id, h.relay.url, unixNow());
    db.exec("PRAGMA user_version = 2");
    db.close();
    await h.start(over);
    await waitFor(
      () => pushes("phone").some((p) => p.id === restricted.id),
      10000,
      "restricted event replayed from the conservative boundary",
    );
    expect(cp(sub.id, "public", "priv-b")).toBe(created);
  });
});
