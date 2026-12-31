/** A personal gateway that signs in at relays as the one person it is for (GUIDE §1.15). */
import { type Diagnostics, finalizeEvent, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import type { GatewayOptions } from "../src/gateway.ts";
import { KeySigner } from "../src/signer.ts";
import { note, sleep, waitFor } from "./support/harness.ts";
import { asked, listOf, mention, on } from "./support/outside.ts";
import { personalWorld, pk, sk } from "./support/person.ts";
import type { TestRelay } from "./support/relay.ts";
import { MadeUpSigner } from "./support/signer.ts";

const { world, relay, membersOnly, diagnostics, at, told, me, wrap, ...they } = personalWorld();
const { stateAt, becomes, test, questions } = they;

let signer: MadeUpSigner;
/** Seconds that the gateway's clock runs ahead. */
let ahead: number;
beforeEach(() => {
  signer = new MadeUpSigner(sk);
  ahead = 0;
});

const unpaired = (): GatewayOptions => ({ now: () => unixNow() + ahead });
const options = (): GatewayOptions => ({ signer, ...unpaired() });
const settings = (over: ConfigInput = {}): ConfigInput => on({ owner: pk, ...over });
const start = (over: ConfigInput = {}) => world.h.start(settings(over), options());

describe("signed in as the person", () => {
  it("their messages ring, from a relay that shows them to nobody else", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    expect((await diagnostics(p)).readiness.dm).toBe("ok");
    const message = wrap();
    r.publish(message);
    await waitFor(() => told(p).includes(message.id));
    expect(world.h.push.for(p.device)[0]).toMatchObject({ category: "dm" });
    expect(world.h.push.for(p.device)[0]).not.toHaveProperty("from");
    await becomes(p, r, "dm", "caught-up");
    // Once, as them, and never as the gateway.
    expect(r.authEvents.map((e) => e.pubkey)).toEqual([pk]);
  });

  it("whom they want to hear of no relay learns from their own key", async () => {
    const r = await relay();
    await start();
    const p = await me([r], [r]);
    await world.h.nip98(sk, "PATCH", `/subscriptions/${p.id}`, {
      generation: 2,
      preferences: { categories: ["mention", "dm", "post"], public_mute_list: false },
    });
    const bob = TEST_PUBKEYS.bob;
    const authors = { authors: [bob], replies: true };
    const { status } = await world.h.bearer(
      p.token,
      "PUT",
      `/subscriptions/${p.id}/authors`,
      authors,
    );
    expect(status).toBe(204);
    await waitFor(async () => (await diagnostics(p)).readiness.post === "ok");
    await becomes(p, r, "dm", "quiet");
    r.publish(note(TEST_SECRET_KEYS.bob, [["acl", pk]], "among us"));
    const post = note(TEST_SECRET_KEYS.bob, [], "for everybody");
    r.publish(post);
    await waitFor(() => told(p).length > 0);
    await sleep(200);
    expect(told(p)).toEqual([post.id]);
    const asking = r.reqs.filter((q) => JSON.stringify(q.filters).includes(bob));
    expect(asking.map((q) => q.authed)).toEqual([undefined]);
  });

  it("only where the relay asks for it, and beside the anonymous connection", async () => {
    const [open, members] = [await relay(), await membersOnly()];
    await start();
    const p = await me([open, members], []);
    await becomes(p, open, "public", "caught-up");
    await becomes(p, members, "public", "caught-up");
    expect((await diagnostics(p)).readiness.public).toBe("ok");
    // Both sent a challenge.
    expect(signer.asked.map((a) => a.relay)).toEqual([members.url]);
    expect([open.openConnections, members.openConnections]).toEqual([1, 2]);
  });

  it("also where the relay's description or an EOSE says that a sign-in shows more", async () => {
    const [described, hints] = [await membersOnly(), await relay()];
    described.nip11 = { name: "members", limitation: { auth_required: true } };
    hints.hintsAtMore = true;
    await start();
    const p = await me([described, hints], []);
    await becomes(p, described, "public", "caught-up");
    await waitFor(() => hints.auths === 1);
    await becomes(p, hints, "public", "caught-up");
    // Nobody knocks anonymously where the description says that it is of no use.
    expect(described.openSubs().map((c) => c.authed)).toEqual([pk]);
    const post = note(
      TEST_SECRET_KEYS.bob,
      [
        ["p", pk],
        ["acl", pk],
      ],
      "among us",
    );
    hints.publish(post);
    await waitFor(() => told(p).includes(post.id));
  });

  it("a post rings with name and text only if the public may read it too", async () => {
    const r = await relay();
    r.refuseReq = (id) => (id.startsWith("ra:") ? "auth-required: who are you" : undefined);
    await start();
    const p = await me([r], []);
    await becomes(p, r, "public", "caught-up");
    const forAll = mention(p, "for everybody");
    const forMembers = note(
      TEST_SECRET_KEYS.bob,
      [
        ["p", pk],
        ["acl", pk],
      ],
      "among us",
    );
    r.publish(forAll);
    r.publish(forMembers);
    await waitFor(() => told(p).length === 2);
    const pushes = new Map(world.h.push.for(p.device).map((x) => [x.id, x]));
    expect(pushes.get(forAll.id)).toMatchObject({ from: forAll.pubkey, preview: "for everybody" });
    expect(pushes.get(forMembers.id)).not.toHaveProperty("from");
    expect(pushes.get(forMembers.id)).not.toHaveProperty("preview");
  });

  it("what came between a refusal and the sign-in is not lost", async () => {
    const r = await membersOnly();
    signer.does = "hold";
    await start();
    const p = await me([r], []);
    await waitFor(() => signer.asked.length === 1);
    const post = mention(p, "meanwhile", unixNow() + 1);
    r.store(post);
    await sleep(1100);
    signer.release();
    await waitFor(() => told(p).includes(post.id));
  });

  it("goes on after a restart where it was", async () => {
    const [messages, members] = [await relay(), await membersOnly()];
    await start();
    const p = await me([members], [messages]);
    await becomes(p, messages, "dm", "quiet");
    await becomes(p, members, "public", "caught-up");
    await world.h.gateway.stop();
    const [message, post] = [wrap(), mention(p)];
    messages.store(message);
    members.store(post);
    await start();
    await waitFor(() => told(p).length === 2);
    expect(new Set(told(p))).toEqual(new Set([message.id, post.id]));
    expect((await diagnostics(p)).gap).toBeNull();
  });
});

describe("only for the person, and only where they turned it on", () => {
  it("nothing is signed at a fallback relay, one of nobody's list, or one that calls", async () => {
    const [fallback, unread] = [await membersOnly(), await relay()];
    await start({ fallbackRelays: [fallback.url] });
    const p = await me([], [], {
      fallback: true,
      nip9a: [{ url: unread.url, d: "d1", refetch: true }],
    });
    await becomes(p, fallback, "public", "auth-required");
    // A list for messages, and the source is off.
    await world.h.bearer(p.token, "POST", `/subscriptions/${p.id}/lists`, {
      lists: [listOf(sk, [unread], unixNow() + 5, 10050)],
    });
    await sleep(500);
    expect([signer.asked, fallback.auths, unread.connections]).toEqual([[], 0, 0]);
  });

  it("the same relay in the person's own list gets a sign-in", async () => {
    const r = await membersOnly();
    await start({ fallbackRelays: [r.url] });
    const p = await me([r], [], { fallback: true });
    await becomes(p, r, "public", "caught-up");
    expect(r.authEvents.map((e) => e.pubkey)).toEqual([pk]);
  });

  it("a source that is turned off ends the connection at once", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    await world.h.nip98(sk, "PATCH", `/subscriptions/${p.id}`, {
      generation: 2,
      relays: { dm_relays: false },
    });
    await waitFor(() => r.openConnections === 0, 2000);
  });

  it("does not start with a database that others are registered in", async () => {
    await world.h.start(on());
    await world.h.subscribe(TEST_SECRET_KEYS.bob, await world.h.push.device("bob"));
    await world.h.gateway.stop();
    await expect(start()).rejects.toThrow("registrations of others than OWNER");
  });

  it("a gateway for everybody takes no signer, and signs in nowhere", async () => {
    const r = await relay();
    await world.h.start(on({ externalDm: true }));
    expect(() => world.h.gateway.signIns.set(signer)).toThrow("does not sign in for that person");
    const p = await me([], [r]);
    await becomes(p, r, "dm", "auth-required");
    expect(r.auths).toBe(0);
  });
});

describe("a signer that does not do what it should", () => {
  const quick = { timing: { signerTimeoutSeconds: 0.2 } };

  it("silent: posts go on, the diagnostics say why, and it is asked again when they are there", async () => {
    const r = await relay();
    signer.does = "hold";
    await start(quick);
    const p = await me([r], [r]);
    await waitFor(async () => (await stateAt(p, r, "dm"))[1] === "your signer did not answer");
    expect((await at(p, r))?.state).toEqual({ public: "caught-up", dm: "auth-required" });
    const post = mention(p);
    r.publish(post);
    await waitFor(() => told(p).includes(post.id));
    // A lost connection is no reason to ask again so soon.
    r.dropConnections();
    await becomes(p, r, "public", "caught-up");
    await sleep(1500);
    expect(signer.asked).toHaveLength(1);

    signer.does = "sign";
    expect((await test(p)).status).toBe(202);
    await becomes(p, r, "dm", "quiet");
    expect([questions("silent"), questions("signed")]).toEqual([1, 1]);
  });

  it("silent: it is asked again after five minutes, then after ten", async () => {
    const r = await relay();
    signer.does = "hold";
    await start(quick);
    const p = await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    ahead = 290;
    await sleep(600);
    expect(signer.asked).toHaveLength(1);
    ahead = 310;
    await waitFor(() => questions("silent") === 2);
    ahead = 800;
    await sleep(600);
    expect(signer.asked).toHaveLength(2);
    signer.does = "sign";
    ahead = 1000;
    await becomes(p, r, "dm", "quiet");
    expect(signer.asked).toHaveLength(3);
  });

  it("takes a second to answer: it is asked once, and so is the relay that then says nothing", async () => {
    const [r, mute] = [await relay(), await relay()];
    mute.ignoreAuth = true;
    signer.reachable = false;
    signer.does = "hold";
    await start();
    const p = await me([], [r, mute]);
    const why = "your signer cannot be reached: none of its relays answers";
    await they.says(p, r, "dm", why);
    await they.says(p, mute, "dm", why);
    signer.reachable = true;
    await waitFor(() => signer.asked.length === 2);
    await sleep(700);
    signer.release();
    await becomes(p, r, "dm", "quiet");
    await sleep(700);
    expect([signer.asked.length, r.auths, mute.auths]).toEqual([2, 1, 1]);
  });

  it("silent for days: a relay that says 'restricted' all the while is there when they tap", async () => {
    const r = await relay();
    r.refuseReq = (_id, _filters, authed) =>
      authed === undefined ? "restricted: not for unauthenticated users" : undefined;
    signer.does = "hold";
    await start(quick);
    const p = await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    r.dropConnections();
    ahead = 4000;
    await waitFor(() => r.connections === 2 && questions("silent") === 2);
    ahead += 3 * 86400;
    r.dropConnections();
    signer.does = "sign";
    await test(p);
    await becomes(p, r, "dm", "quiet");
  });

  it("silent: a relay that hangs up on whoever does not sign in makes no wait shorter", async () => {
    const r = await relay();
    signer.does = "hold";
    await start(quick);
    await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    r.dropConnections();
    ahead = 310;
    await waitFor(() => questions("silent") === 2);
    r.dropConnections();
    await sleep(200);
    ahead = 800;
    await sleep(1000);
    expect(signer.asked).toHaveLength(2);
    ahead = 1000;
    await waitFor(() => questions("silent") === 3);
  });

  it.each(["hold", "refuse"] as const)(
    "%s: a relay that shows messages to everybody goes on ringing, over a lost connection too",
    async (does) => {
      const r = await relay();
      r.servesAnyway = true;
      signer.does = does;
      await start(quick);
      const p = await me([], [r]);
      await waitFor(() => questions("silent") + questions("refused") === 1);
      const [before, meanwhile, after] = [wrap(), wrap(), wrap()];
      r.publish(before);
      await waitFor(() => told(p).includes(before.id));
      r.dropConnections();
      r.store(meanwhile);
      await waitFor(() => told(p).includes(meanwhile.id));
      r.publish(after);
      await waitFor(() => told(p).includes(after.id));
      expect(signer.asked).toHaveLength(1);
      expect((await diagnostics(p)).gap).toBeNull();
    },
  );

  it("refuses: a relay that shows nothing without a sign-in is left alone, for an hour at a time", async () => {
    const r = await membersOnly();
    signer.does = "refuse";
    await start(quick);
    const p = await me([], [r]);
    const why = "your signer refused to sign in at this relay";
    await they.says(p, r, "dm", why);
    r.dropConnections();
    ahead = 600;
    await sleep(1500);
    expect(r.connections).toBe(1);
    expect(await stateAt(p, r, "dm")).toEqual(["auth-required", why]);
    ahead = 4300;
    await waitFor(() => r.connections === 2);
    expect(signer.asked).toHaveLength(1);
    r.dropConnections();
    signer.does = "sign";
    await test(p);
    ahead = 4400;
    await becomes(p, r, "dm", "quiet");
  });

  it("answers after half an hour: what came meanwhile rings if its date says so, or is told as a gap", async () => {
    const [r, quiet] = [await membersOnly(), await membersOnly()];
    signer.does = "hold";
    await start(quick);
    const p = await me([], [r]);
    const other = await me([], [quiet]);
    await waitFor(() => questions("silent") === 2);
    const began = unixNow();
    const dated = note(TEST_SECRET_KEYS.bob, [["p", pk]], "sealed", began + 900, 1059);
    // Its date is blurred, as most are: it may have lain there before.
    const blurred = wrap();
    r.store(dated);
    r.store(blurred);
    signer.does = "sign";
    ahead = 1800;
    await test(p);
    await waitFor(() => told(p).includes(dated.id));
    await becomes(p, r, "dm", "caught-up");
    await becomes(other, quiet, "dm", "quiet");
    expect(told(p)).not.toContain(blurred.id);
    const { gap, readiness } = await diagnostics(p);
    expect(gap?.from).toBeLessThanOrEqual(began);
    expect(gap?.until).toBeGreaterThanOrEqual(began + 1800);
    expect(readiness.dm).toBe("degraded");
    // Nothing came there, so nothing was missed.
    expect((await diagnostics(other)).gap).toBeNull();
  });

  it("a no holds until the person is there, whatever the relay does", async () => {
    const r = await relay();
    signer.does = "refuse";
    await start(quick);
    const p = await me([], [r]);
    const why = "your signer refused to sign in at this relay";
    await waitFor(async () => (await stateAt(p, r, "dm"))[1] === why);
    r.rechallenge();
    r.dropConnections();
    ahead = 86400;
    // Connected again, and as before.
    await waitFor(() => r.connections > 1);
    await they.says(p, r, "dm", why);
    expect([signer.asked.length, r.auths]).toEqual([1, 0]);
    signer.does = "sign";
    await test(p);
    await becomes(p, r, "dm", "quiet");
  });

  it("signs something else: nothing of it reaches the relay", async () => {
    const r = await relay();
    signer.instead = (t) => finalizeEvent({ ...t, kind: 1, content: "hello from me" }, sk);
    await start(quick);
    const p = await me([], [r]);
    await waitFor(async () => /something else/.test(String((await stateAt(p, r, "dm"))[1])));
    expect([questions("invalid"), r.auths, r.events]).toEqual([1, 0, []]);
  });

  it("is taken away: what was signed in ends at once, and the rest goes on", async () => {
    const r = await relay();
    await start();
    const p = await me([r], [r]);
    await becomes(p, r, "dm", "quiet");
    await becomes(p, r, "public", "caught-up");
    expect(r.openConnections).toBe(2);
    world.h.gateway.signIns.remove(pk);
    await waitFor(() => r.openSubs().every((c) => c.authed === undefined), 1000);
    await becomes(p, r, "dm", "auth-required");
    expect((await stateAt(p, r, "dm"))[1]).toContain("you have given this server no signer");
    expect((await at(p, r))?.state.public).toBe("caught-up");
    world.h.gateway.signIns.set(signer);
    await becomes(p, r, "dm", "quiet");
  });
});

it.each(["the pairing ends", "it starts without the key file"])(
  "%s: until when somebody was read as them is in the database no more, for no device",
  async (how) => {
    const r = await relay();
    await start();
    const [rings, off, gone] = [await me([r], [r]), await me([r], [r]), await me([r], [r])];
    for (const p of [rings, off, gone]) {
      await becomes(p, r, "dm", "quiet");
    }
    await world.h.nip98(sk, "PATCH", `/subscriptions/${off.id}`, {
      generation: 2,
      preferences: { categories: ["mention"], public_mute_list: false },
    });
    world.h.push.status.set(gone.device, 410);
    r.publish(mention(gone));
    const { store } = world.h.gateway;
    await waitFor(() => store.getSubscription(gone.id)?.status === "gone");
    const asThem = () =>
      world.h.gateway.store.allCheckpoints().filter((c) => c.conn.startsWith("priv"));
    expect(new Set(asThem().map((c) => c.sub_id))).toEqual(new Set([rings.id, off.id, gone.id]));

    if (how === "the pairing ends") {
      world.h.gateway.signIns.remove(pk);
    } else {
      await world.h.restart(settings(), unpaired());
    }
    expect(asThem()).toEqual([]);
    await becomes(rings, r, "dm", "auth-required");
  },
);

it("nor does the way it goes on say so, at a relay that shows messages to nobody else", async () => {
  const r = await membersOnly();
  await start({ timing: { probeIntervalSeconds: 0.1 } });
  const p = await me([], [r]);
  await becomes(p, r, "dm", "quiet");
  const times = () => world.h.gateway.store.allCheckpoints().map((c) => c.checkpoint);
  ahead = 5 * 86400;
  const read = unixNow() + ahead;
  await waitFor(() => times().some((t) => t >= read));
  await world.h.gateway.stop();
  ahead += 7200;
  await world.h.start(settings(), unpaired());
  await becomes(p, r, "dm", "auth-required");
  expect(times().filter((t) => Math.abs(t - read) < 3600)).toEqual([]);
  expect((await diagnostics(p)).gap).toBeNull();
});

describe("a relay that sends a challenge and shows messages to everybody", () => {
  const quick = { timing: { signerTimeoutSeconds: 0.2 } };
  /** Dated nearly two days too early, as may be. */
  const blurred = () => {
    const at = unixNow() + ahead - 2 * 86400 + 300;
    return note(TEST_SECRET_KEYS.bob, [["p", pk]], "sealed", at, 1059);
  };
  const open = async () => {
    const r = await relay();
    r.servesAnyway = true;
    return r;
  };
  const startWith = (has: boolean) => world.h.start(settings(quick), has ? options() : unpaired());

  it.each([
    ["comes", false, true],
    ["goes", true, false],
    ["stays and says no", true, true],
  ])("rings for what came while the gateway was stopped and a signer %s", async (how, was, is) => {
    const r = await open();
    signer.does = how === "goes" ? "sign" : "refuse";
    await startWith(was);
    const p = await me([], [r]);
    const [before, meanwhile] = [wrap(), blurred()];
    await waitFor(() => r.openSubs().some((c) => c.subs.length > 0));
    await waitFor(() => !was || questions("signed") + questions("refused") === 1);
    r.publish(before);
    await waitFor(() => told(p).includes(before.id));
    await world.h.gateway.stop();
    r.store(meanwhile);
    ahead = 7200;
    signer.does = how === "comes" ? "sign" : "refuse";
    await startWith(is);
    await waitFor(() => told(p).includes(meanwhile.id));
    expect(told(p)).toEqual([before.id, meanwhile.id]);
    expect((await diagnostics(p)).gap).toBeNull();
  });

  // No question for such a device was ever answered without the sign-in, so nobody knows that the relay does.
  it.each([
    ["was registered while the relay was signed in, and the gateway stopped", 0, "stopped"],
    ["was registered while the relay was signed in, and the connection was lost", 0, "lost"],
    ["had its first answer only after the sign-in, and the gateway stopped", 300, "stopped"],
  ])("rings for what came while the signer went, on a device that %s", async (_, late, how) => {
    const r = await open();
    r.eoseDelayMs = late;
    await startWith(true);
    const first = await me([], [r]);
    await becomes(first, r, "dm", "quiet");
    const p = late > 0 ? first : await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    const [before, meanwhile] = [wrap(), blurred()];
    r.publish(before);
    await waitFor(() => told(p).includes(before.id));
    if (how === "lost") {
      r.refuse = { status: 503 };
      r.dropConnections();
      r.store(meanwhile);
      world.h.gateway.signIns.remove(pk);
      await sleep(300);
      r.refuse = undefined;
    } else {
      await world.h.gateway.stop();
      r.store(meanwhile);
      ahead = 7200;
      await startWith(false);
    }
    await waitFor(() => told(p).includes(meanwhile.id));
    expect(told(p)).toEqual([before.id, meanwhile.id]);
    expect((await diagnostics(p)).gap).toBeNull();
  });

  it("tells of a gap if the gateway stood still for days before it started without the signer", async () => {
    const r = await open();
    r.eoseDelayMs = 300;
    await startWith(true);
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    await world.h.gateway.stop();
    // It came on the first of three days, and is dated two days before that.
    r.store(blurred());
    ahead = 3 * 86400;
    await startWith(false);
    await becomes(p, r, "dm", "auth-required");
    expect((await diagnostics(p)).gap).not.toBeNull();
  });

  it("tells of a gap if the sign-in was faster than what it shows without one", async () => {
    const r = await open();
    await startWith(false);
    const p = await me([], [r]);
    await waitFor(() => r.openSubs().some((c) => c.subs.length > 0));
    await sleep(200);
    await world.h.gateway.stop();
    r.store(blurred());
    ahead = 7200;
    r.holdReqs = (id) => id === "rp:1";
    await startWith(true);
    await becomes(p, r, "dm", "caught-up");
    expect(r.held).toHaveLength(1);
    expect((await diagnostics(p)).gap?.from).toBeLessThanOrEqual(unixNow());
  });

  it("rings for what came while its connection was lost and a signer was paired", async () => {
    const r = await open();
    await startWith(false);
    const p = await me([], [r]);
    const [before, meanwhile] = [wrap(), blurred()];
    await waitFor(() => r.openSubs().some((c) => c.subs.length > 0));
    r.publish(before);
    await waitFor(() => told(p).includes(before.id));
    r.refuse = { status: 503 };
    r.dropConnections();
    r.store(meanwhile);
    world.h.gateway.signIns.set(signer);
    await sleep(300);
    r.refuse = undefined;
    await waitFor(() => told(p).includes(meanwhile.id));
    expect((await diagnostics(p)).gap).toBeNull();
  });

  it("tells of no gap after days in which the signer said no and nothing was missed", async () => {
    const r = await open();
    signer.does = "refuse";
    const often = { signerTimeoutSeconds: 0.2, probeIntervalSeconds: 0.1 };
    await start({ timing: often });
    const p = await me([], [r]);
    await waitFor(() => questions("refused") === 1);
    for (let day = 1; day <= 4; day++) {
      ahead = day * 20 * 3600;
      const { length } = r.reqs;
      await waitFor(() => r.reqs.length > length + 3);
    }
    r.dropConnections();
    const message = blurred();
    r.store(message);
    // The push service refuses what is signed days ahead, so what counts is that it is on its way.
    await waitFor(() => /outcome="queued"} 1\n/.test(world.h.gateway.metricsText()));
    expect((await diagnostics(p)).gap).toBeNull();
  });
});

it("a message that a new relay had already, and another one still owes, is told as a gap", async () => {
  const [owes, old, added] = [await membersOnly(), await relay(), await relay()];
  added.servesAnyway = true;
  await start({ timing: { signerTimeoutSeconds: 0.2 } });
  const p = await me([], [owes]);
  await becomes(p, owes, "dm", "quiet");
  const list = async (later: number, ...relays: (typeof owes)[]) =>
    world.h.bearer(p.token, "POST", `/subscriptions/${p.id}/lists`, {
      lists: [listOf(sk, relays, unixNow() + later, 10050)],
    });
  // Nothing is owed yet: what a new relay has is old.
  old.store(wrap());
  await list(5, owes, old);
  await becomes(p, old, "dm", "caught-up");
  expect((await diagnostics(p)).gap).toBeNull();

  signer.does = "hold";
  owes.dropConnections();
  await waitFor(() => questions("silent") === 1);
  const message = wrap();
  owes.store(message);
  added.store(message);
  await list(10, owes, old, added);
  await waitFor(() => questions("silent") === 2);
  await sleep(100);
  signer.does = "sign";
  await test(p);
  await becomes(p, owes, "dm", "caught-up");
  await becomes(p, added, "dm", "caught-up");
  expect(told(p)).not.toContain(message.id);
  expect((await diagnostics(p)).gap?.from).toBeLessThanOrEqual(unixNow());
});

describe("two relays for messages, of which one signs them in later than the other", () => {
  /** How far they were read without a sign-in. */
  const openly = (r: TestRelay, conn = "priv-u"): number | undefined =>
    world.h.gateway.store.allCheckpoints().find((c) => c.relay === r.url && c.conn === conn)
      ?.checkpoint;
  const both = async () => {
    const [first, second] = [await relay(), await relay()];
    // It has lain there for a while, and the other relay has never had it.
    first.store(wrap());
    return [first, second] as const;
  };

  it("nothing was missed when they are registered", async () => {
    const [first, second] = await both();
    signer.does = "hold";
    await start();
    const p = await me([], [first, second]);
    await waitFor(() => signer.asked.length === 2 && openly(first) && openly(second));
    signer.release(first.url);
    await becomes(p, first, "dm", "caught-up");
    signer.release(second.url);
    await becomes(p, second, "dm", "quiet");
    expect(await diagnostics(p)).toMatchObject({ gap: null, readiness: { dm: "ok" } });
  });

  it("nor when their signer is paired, also if a relay is slow to connect", async () => {
    const [first, second] = await both();
    await world.h.start(settings(), unpaired());
    const p = await me([], [first, second]);
    await waitFor(() => openly(first, "anon") && openly(second, "anon"));
    // Checkpoints of quiet relays move every ten minutes only.
    ahead = 300;
    signer.does = "hold";
    second.holdReqs = (id) => id.startsWith("rp:");
    world.h.gateway.signIns.set(signer);
    await waitFor(() => signer.asked.length === 2 && second.held.length > 0);
    signer.release(first.url);
    await becomes(p, first, "dm", "caught-up");
    second.holdReqs = undefined;
    second.releaseHeld();
    signer.release(second.url);
    await becomes(p, second, "dm", "quiet");
    expect(await diagnostics(p)).toMatchObject({ gap: null, readiness: { dm: "ok" } });
  });

  it("a message that one has held back for hours, and that a new one shows, is told as a gap", async () => {
    const [owes, added] = [await relay(), await relay()];
    added.servesAnyway = true;
    signer.does = "hold";
    await start({ timing: { signerTimeoutSeconds: 0.2, probeIntervalSeconds: 0.1 } });
    const p = await me([], [owes]);
    const began = unixNow();
    await waitFor(() => questions("silent") === 1);
    // It came in the second hour, and is dated more than two days before the new relay is read.
    const hours = 3600;
    const dated = began + 4.5 * hours - 2 * 86400;
    const message = note(TEST_SECRET_KEYS.bob, [["p", pk]], "sealed", dated, 1059);
    owes.store(message);
    added.store(message);
    ahead = 5 * hours;
    await waitFor(() => (openly(owes) ?? 0) >= began + 5 * hours);
    await world.h.bearer(p.token, "POST", `/subscriptions/${p.id}/lists`, {
      lists: [listOf(sk, [owes, added], unixNow() + 5, 10050)],
    });
    await waitFor(() => openly(added) && questions("silent") === 3);
    await sleep(100);
    signer.does = "sign";
    await test(p);
    await becomes(p, owes, "dm", "caught-up");
    await becomes(p, added, "dm", "caught-up");
    expect(told(p)).not.toContain(message.id);
    const { gap, readiness } = await diagnostics(p);
    expect(gap?.from).toBeLessThanOrEqual(began);
    expect(gap?.until).toBeGreaterThanOrEqual(began + 5 * hours);
    expect(readiness.dm).toBe("degraded");
  });
});

describe("a relay that asks too much", () => {
  it("a challenge each minute costs one question", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    for (let minute = 0; minute < 20; minute++) {
      r.rechallenge();
      await sleep(10);
    }
    const message = wrap();
    r.publish(message);
    await waitFor(() => told(p).includes(message.id));
    expect([signer.asked.length, r.auths]).toEqual([1, 1]);
    // Until it refuses something: then the newest one is answered.
    r.closeSubs("rp:", "auth-required: again");
    await waitFor(() => r.auths === 2);
    await becomes(p, r, "dm", "caught-up");
    expect(r.authEvents[1]?.tags[1]?.[1]).toBe(r.challenges[0]);
  });

  it("one that is never content gets six answers at once, and then one in ten minutes", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    for (let i = 0; i < 40; i++) {
      r.rechallenge();
      r.closeSubs("rp:", "auth-required: again");
      await sleep(25);
    }
    expect(signer.asked).toHaveLength(6);
    expect((await stateAt(p, r, "dm"))[1]).toContain("more often than your signer is asked");
    ahead = 660;
    await becomes(p, r, "dm", "quiet");
    expect(signer.asked).toHaveLength(7);
  });

  it("one that ends each connection after a minute is read all the time with a key, which nobody has to tap", async () => {
    const r = await relay();
    await world.h.start(settings({ timing: { probeIntervalSeconds: 3600 } }), {
      ...options(),
      signer: new KeySigner(sk),
    });
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    for (let minute = 1; minute <= 9; minute++) {
      ahead += 60;
      r.dropConnections();
      await waitFor(() => r.auths === minute + 1, 3000, `sign-in ${minute + 1}`);
    }
    await becomes(p, r, "dm", "quiet");
    const message = wrap();
    r.publish(message);
    await waitFor(() => told(p).includes(message.id));
  });

  it("one that does not take the sign-in is not asked the same again and again", async () => {
    const r = await relay();
    r.rejectAuth = true;
    r.authRefusal = "restricted: not a member";
    await start();
    const p = await me([], [r]);
    await waitFor(async () => (await stateAt(p, r, "dm"))[1] === "restricted: not a member");
    r.rechallenge();
    r.dropConnections();
    await sleep(1500);
    expect(signer.asked).toHaveLength(1);
  });
});

it.each(["at once", "after a while"])(
  "a relay that says 'restricted' before the sign-in, answered %s, is not left for it",
  async (when) => {
    const r = await relay();
    const no =
      "restricted: this relay does not serve kind-4 to unauthenticated users, does your client implement NIP-42?";
    r.refuseReq = (_id, filters, authed) =>
      authed === undefined && filters.some((f) => f.kinds?.includes(4)) ? no : undefined;
    signer.does = when === "at once" ? "sign" : "hold";
    await start();
    const p = await me([], [r]);
    if (signer.does === "hold") {
      await they.says(p, r, "dm", no);
      expect((await stateAt(p, r, "dm"))[0]).toBe("auth-required");
      signer.release();
    }
    await becomes(p, r, "dm", "quiet");
    const message = wrap();
    r.publish(message);
    await waitFor(() => told(p).includes(message.id));
    expect([r.connections, signer.asked.length]).toEqual([1, 1]);
    // Now it means them.
    r.closeSubs("rp:", "restricted: not for you");
    await becomes(p, r, "dm", "rejected");
    await waitFor(() => r.openConnections === 0);
  },
);

it("a text of a kilobyte is no challenge, and does not get to the signer", async () => {
  const r = await relay();
  await start();
  const p = await me([], [r]);
  await becomes(p, r, "dm", "quiet");
  r.rechallenge("I owe you. ".repeat(100));
  r.closeSubs("rp:", "auth-required: again");
  await waitFor(async () => /too long/.test(String((await stateAt(p, r, "dm"))[1])));
  expect([signer.asked.length, r.auths]).toEqual([1, 1]);
});

describe("what others see", () => {
  it("nobody else stands in a question on the person's connection, and the log names nothing", async () => {
    const [messages, members, refuses] = [await relay(), await membersOnly(), await relay()];
    refuses.rejectAuth = true;
    // A relay may repeat what it was sent.
    const secret = "challenge-that-is-in-no-log";
    refuses.authRefusal = `invalid: ${secret}`;
    await start();
    const p = await me([members], [messages, refuses]);
    await becomes(p, messages, "dm", "quiet");
    await becomes(p, members, "public", "caught-up");
    await becomes(p, refuses, "dm", "auth-required");
    messages.rechallenge(secret);
    messages.closeSubs("rp:", "auth-required: again");
    await waitFor(() => messages.auths === 2);
    await becomes(p, messages, "dm", "quiet");
    expect(new Set([messages, members].flatMap(asked))).toEqual(new Set([pk]));

    const written = `${world.h.logs.join("\n")}${world.h.gateway.metricsText()}`;
    const challenges = signer.asked.map((a) => a.challenge);
    expect(challenges.length).toBeGreaterThan(3);
    const hidden = [
      ...challenges,
      ...[messages, members, refuses].flatMap((r) => [r.url, ...r.authEvents.map((e) => e.sig)]),
      pk,
      Buffer.from(sk).toString("hex"),
    ];
    for (const word of hidden) {
      expect(written).not.toContain(word);
    }
    const answer: Diagnostics = await diagnostics(p);
    expect(JSON.stringify(answer)).not.toContain(members.authEvents[0]?.sig);
  });
});
