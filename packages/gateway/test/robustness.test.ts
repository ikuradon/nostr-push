/**
 * Review round 1 regressions, end to end: lease refresh, half-open relay sockets, fully
 * AUTH-gated relays across restarts, per-connection checkpoints, anonymous lookups bound to
 * the anonymous socket.
 */
import { CATEGORY_KINDS, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";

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
