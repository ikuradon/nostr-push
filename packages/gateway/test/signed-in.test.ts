/** A personal gateway that signs in at relays as the one person it is for (GUIDE §1.15). */
import {
  type Diagnostics,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import type { GatewayOptions } from "../src/gateway.ts";
import { note, sleep, waitFor } from "./support/harness.ts";
import { asked, listOf, mention, on, outsideWorld, type Person } from "./support/outside.ts";
import type { TestRelay } from "./support/relay.ts";
import { MadeUpSigner } from "./support/signer.ts";

const world = outsideWorld();
const { relay, diagnostics, at, told } = world;

const sk = TEST_SECRET_KEYS.alice;
const pk = getPublicKey(sk);
let signer: MadeUpSigner;
/** Seconds that the gateway's clock runs ahead. */
let ahead: number;
beforeEach(() => {
  signer = new MadeUpSigner(sk);
  ahead = 0;
});

const options = (): GatewayOptions => ({ signer, now: () => unixNow() + ahead });
const settings = (over: ConfigInput = {}): ConfigInput => on({ owner: pk, ...over });
const start = (over: ConfigInput = {}) => world.h.start(settings(over), options());

/** The person, with relays for posts and for messages. */
const me = async (
  posts: TestRelay[],
  messages: TestRelay[],
  relays: Record<string, unknown> = {},
): Promise<Person> => {
  const device = `phone${world.next()}`;
  const s = await world.h.subscribe(sk, await world.h.push.device(device), {
    preferences: { categories: ["mention", "dm"], public_mute_list: false },
    relays: { nip65_read: posts.length > 0, dm_relays: messages.length > 0, ...relays },
    lists: [listOf(sk, posts), listOf(sk, messages, unixNow(), 10050)],
  });
  return { ...s, sk, pk, device };
};
const wrap = () => note(generateSecretKey(), [["p", pk]], "sealed", unixNow() - 1000, 1059);
const stateAt = async (p: Person, r: TestRelay, g: "public" | "dm") => {
  const o = await at(p, r);
  return [o?.state[g], o?.message];
};
const becomes = (p: Person, r: TestRelay, g: "public" | "dm", state: string) =>
  waitFor(async () => (await stateAt(p, r, g))[0] === state, 8000, `${g} ${state}`);
const test = (p: Person) => world.h.bearer(p.token, "POST", `/subscriptions/${p.id}/test`);
const questions = (result: string): number =>
  Number(
    new RegExp(`nostr_push_signer_questions_total{result="${result}"} (\\d+)`).exec(
      world.h.gateway.metricsText(),
    )?.[1] ?? 0,
  );

/** Shows posts and messages only to whoever is signed in. */
const membersOnly = async (): Promise<TestRelay> => {
  const r = await relay();
  r.authRequiredForAll = true;
  return r;
};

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
    await sleep(1500);
    expect([signer.asked.length, r.auths]).toEqual([1, 0]);
    expect(await stateAt(p, r, "dm")).toEqual(["auth-required", why]);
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
