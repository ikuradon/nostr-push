/** The users' own lists, read on the attached relay (GUIDE §1.2), end to end. */
import { finalizeEvent, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import type { GatewayOptions } from "../src/gateway.ts";
import { ListReader } from "../src/relay/lists.ts";
import { BUILTIN_LIMITS } from "../src/relay/planner.ts";
import { createHarness, type Harness, isWireOf, note, sleep, waitFor } from "./support/harness.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const B = TEST_PUBKEYS.bob;
const C = TEST_PUBKEYS.carol;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

/** A list of alice's (or of `sk`), `age` seconds old. */
const list = (kind: number, tags: string[][], age = 0, sk = alice) =>
  finalizeEvent({ kind, created_at: unixNow() - age, tags, content: "" }, sk);

const follows = { preferences: { categories: ["mention"], from: "follows" } };
const everybody = { preferences: { categories: ["mention"], public_mute_list: false } };

/** The questions for lists the relay got, and those open now. */
const asked = (from = 0) =>
  h.relay.reqs.slice(from).filter((r) => r.filters.some((f) => f.authors !== undefined));
const open = () =>
  h.relay
    .openSubs()
    .flatMap((c) => c.subs)
    .filter((s) => s.filters.some((f) => f.authors !== undefined));
/** Waits until one question for lists is open that asks for exactly these people. */
const listening = (...people: string[]) =>
  waitFor(() => {
    const now = open();
    const authors = now[0]?.filters.flatMap((f) => f.authors ?? []) ?? [];
    const live = now[0]?.filters.every((f) => f.since !== undefined);
    return now.length === 1 && live && [...authors].sort().join() === [...people].sort().join();
  });

/** Whether a post that names alice rings at `name`. */
const rings = async (name: string, subId: string, sk: Uint8Array): Promise<boolean> => {
  const e = note(sk, [["p", A]], `hello ${Math.random()}`);
  h.relay.publish(e);
  const { store } = h.gateway;
  await waitFor(() => store.isSeen(subId, e.id) && store.queueDepth() === 0);
  return h.push.for(name).some((p) => p.id === e.id);
};
const held = (subId: string, kind: number) => h.gateway.store.getList(subId, kind)?.id;

const start = async (over: ConfigInput = {}, opts: GatewayOptions = {}) => {
  await h.start(over, opts);
};

describe("lists read on the attached relay", () => {
  it("somebody followed or muted on another device counts without a visit of the client", async () => {
    await start();
    const sub = await h.subscribe(alice, await h.push.device("phone"), {
      ...follows,
      lists: [list(3, [["p", C]], 1000)],
    });
    await h.ready();
    await listening(A);
    expect(await rings("phone", sub.id, bob)).toBe(false);

    const now = list(3, [["p", B]]);
    h.relay.publish(now);
    await waitFor(() => held(sub.id, 3) === now.id);
    expect(await rings("phone", sub.id, bob)).toBe(true);
    expect(await rings("phone", sub.id, carol)).toBe(false);

    const muted = list(10000, [["p", B]]);
    h.relay.publish(muted);
    await waitFor(() => held(sub.id, 10000) === muted.id);
    expect(await rings("phone", sub.id, bob)).toBe(false);
  });

  it("reads what the relay already had; without a follow list `missing_lists` names it", async () => {
    h.relay.store(list(10000, [["p", C]], 5000));
    await start();
    const sub = await h.subscribe(alice, await h.push.device("phone"), follows);
    await h.ready();
    await listening(A);
    const missing = async () =>
      (await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`)).body?.missing_lists;
    // Nobody is let through, and the client can say why.
    expect(await rings("phone", sub.id, bob)).toBe(false);
    expect(await missing()).toEqual([3]);

    h.relay.publish(list(3, [["p", B]]));
    await waitFor(async () => JSON.stringify(await missing()) === "[]");
    expect(await rings("phone", sub.id, bob)).toBe(true);
  });

  it("the newest list wins, whoever brought it, an empty one too", async () => {
    h.relay.store(list(3, [["p", C]], 5000));
    await start();
    const mine = list(3, [["p", B]], 100);
    const sub = await h.subscribe(alice, await h.push.device("phone"), {
      ...follows,
      lists: [mine],
    });
    await h.ready();
    await listening(A);
    expect(held(sub.id, 3)).toBe(mine.id);
    expect(await rings("phone", sub.id, bob)).toBe(true);

    const none = list(3, [], 0);
    h.relay.publish(none);
    await waitFor(() => held(sub.id, 3) === none.id);
    expect(await rings("phone", sub.id, bob)).toBe(false);
    await h.bearer(sub.token, "POST", `/subscriptions/${sub.id}/lists`, { lists: [mine] });
    expect(held(sub.id, 3)).toBe(none.id);
  });

  it("asks in one question, only for what a registration needs, and for nobody who left", async () => {
    // A follow list nobody asked for stays at the relay.
    h.relay.store(list(3, [["p", B]], 5000));
    await start();
    const a = await h.subscribe(alice, await h.push.device("a"), {
      preferences: { categories: ["mention"] },
    });
    const b = await h.subscribe(bob, await h.push.device("b"), follows);
    await h.subscribe(carol, await h.push.device("c"), everybody);
    await listening(A, B);
    const kinds = (who: string) =>
      asked()
        .flatMap((r) => r.filters)
        .filter((f) => (f.authors ?? []).includes(who))
        .flatMap((f) => f.kinds ?? []);
    expect([...new Set(kinds(A))]).toEqual([10000]);
    expect([...new Set(kinds(B))].sort()).toEqual([10000, 3]);
    expect(kinds(C)).toEqual([]);
    expect(held(a.id, 3)).toBeUndefined();
    // Only the anonymous connection asks: what the read grant shows is not kept.
    expect(asked().every((r) => r.authed === undefined)).toBe(true);

    // Turning `follows` on reads the list at once.
    await h.nip98(alice, "PATCH", `/subscriptions/${a.id}`, { generation: 2, ...follows });
    await waitFor(() => held(a.id, 3) !== undefined);

    await h.bearer(b.token, "DELETE", `/subscriptions/${b.id}`);
    await listening(A);
    await h.bearer(a.token, "DELETE", `/subscriptions/${a.id}`);
    await waitFor(() => open().length === 0);
  });

  it("a second device gets the lists too, also when it needs one the first had already", async () => {
    h.relay.store(list(3, [["p", B]], 5000));
    await start();
    await h.subscribe(alice, await h.push.device("first"), follows);
    await h.ready();
    await listening(A);
    const second = await h.subscribe(alice, await h.push.device("second"), follows);
    await waitFor(() => held(second.id, 3) !== undefined);
    const third = await h.subscribe(alice, await h.push.device("third"), everybody);
    await h.ready();
    expect(held(third.id, 3)).toBeUndefined();
    await h.nip98(alice, "PATCH", `/subscriptions/${third.id}`, { generation: 2, ...follows });
    await waitFor(() => held(third.id, 3) !== undefined);
  });

  it("finds a change made while the relay was away, without reading everything again", async () => {
    await start();
    const sub = await h.subscribe(alice, await h.push.device("phone"), follows);
    await h.ready();
    await listening(A);
    const before = h.relay.reqs.length;
    const missed = list(3, [["p", B]]);
    h.relay.store(missed);
    h.relay.dropConnections();
    await waitFor(() => held(sub.id, 3) === missed.id);
    expect(asked(before).every((r) => r.filters.every((f) => f.since !== undefined))).toBe(true);
  });

  it("reads many people in turn, within what the relay answers and allows", async () => {
    const people = Array.from({ length: 7 }, (_, i) => new Uint8Array(32).fill(i + 40));
    const lists = people.map((sk) => list(10000, [["p", B]], 5000, sk));
    for (const e of lists) {
      h.relay.store(e);
    }
    // Two people for each answer of 8, and four questions at once: one of each sort.
    h.relay.nip11 = { limitation: { max_subscriptions: 4, max_limit: 8 } };
    h.relay.maxSubs = 4;
    h.relay.maxLimit = 8;
    await start({ limits: { max_subscriptions_per_pubkey: 50 } });
    const subs: { id: string }[] = [];
    for (const [i, sk] of people.entries()) {
      subs.push(await h.subscribe(sk, await h.push.device(`p${i}`)));
    }
    await waitFor(() => subs.every((s, i) => held(s.id, 10000) === lists[i]?.id));
    await listening(...lists.map((e) => e.pubkey));
    await h.ready();
    expect([h.relay.refusedReqs, h.relay.peakSubs <= 4]).toEqual([0, true]);
  });

  it("a relay that refuses the question still notifies, and is not asked again and again", async () => {
    await start({ timing: { reqTimeoutSeconds: 1 } });
    const sub = await h.subscribe(alice, await h.push.device("phone"));
    await h.ready();
    const from = h.relay.reqs.length;
    h.relay.closeSubsWhere((_, f) => f.some((x) => x.authors), "restricted: no lists here");
    h.relay.holdReqs = (id) => id.startsWith("ls:");
    expect(await rings("phone", sub.id, bob)).toBe(true);
    await h.ready();
    await waitFor(() => asked(from).length === 2);
    expect(h.gateway.health().ok).toBe(true);
  });

  it.each(["closed", "notice"] as const)(
    "gives its place back where the relay allows fewer questions than it said (%s)",
    async (mode) => {
      // Two registrations and the probe fill it.
      h.relay.maxSubs = 3;
      h.relay.subLimitMode = mode;
      await start({ timing: { reqTimeoutSeconds: 1 } });
      const sub = await h.subscribe(alice, await h.push.device("phone"));
      await listening(A);
      await h.subscribe(bob, await h.push.device("other"));
      await waitFor(() => h.relay.refusedReqs > 0);
      await waitFor(() => open().length === 0);
      const n = asked().length;
      await h.ready();
      expect(await rings("phone", sub.id, bob)).toBe(true);
      // A probe that was refused without an answer costs its connection once, not each time.
      await sleep(5000);
      expect(asked().length).toBe(n);
      expect(h.relay.connections).toBeLessThanOrEqual(3);
      await h.ready();
    },
  );

  it("a relay that had no room is asked again a day later, on the same connection", async () => {
    let clock = unixNow();
    await start({}, { now: () => clock });
    const sub = await h.subscribe(alice, await h.push.device("phone"), follows);
    await h.ready();
    await listening(A);
    h.relay.closeSubsWhere((id) => isWireOf(id, "anon"), "error: too many concurrent REQs");
    await waitFor(() => open().length === 0);
    clock += 86_000;
    await sleep(1500);
    expect(open()).toEqual([]);

    clock += 400;
    await listening(A);
    const now = list(3, [["p", B]]);
    h.relay.publish(now);
    await waitFor(() => held(sub.id, 3) === now.id);
    expect(h.relay.connections).toBe(2);
  });
});

describe("more people than fit into one question", () => {
  /** A reader with one person for each question, and what it asked. */
  const reader = (truncationCap = 100) => {
    let clock = 10_000;
    const sent: { id: string; who: string; since: unknown }[] = [];
    const lists = new ListReader({
      room: () => true,
      limits: () => ({ ...BUILTIN_LIMITS, maxFilters: 1, truncationCap }),
      maxPubkeysPerFilter: 1,
      marginSeconds: 100,
      timeoutSeconds: 15,
      turnSeconds: 60,
      now: () => clock,
      req: (id, [f = {}]) => {
        sent.push({ id, who: String(f.authors), since: f.since });
        return true;
      },
      close: () => {},
      onList: () => {},
    });
    const pass = (seconds: number) => {
      clock += seconds;
      vi.advanceTimersByTime(seconds * 1000);
    };
    const last = () => sent.at(-1) as (typeof sent)[number];
    const here = (...who: string[]) =>
      lists.update(new Map(who.map((p) => [p, { kinds: [3], again: true }])));
    return { lists, here, pass, last, answer: () => lists.onEose(last().id) };
  };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("they take turns, each from where it was left", () => {
    const { here, pass, last, answer } = reader();
    here("a", "b");
    for (const who of ["a", "b"]) {
      expect(last()).toMatchObject({ who, since: undefined });
      answer();
    }
    expect(last()).toMatchObject({ who: "a", since: 9_900 });
    answer();
    pass(60);
    expect(last()).toMatchObject({ who: "b", since: 9_900 });
    answer();
    pass(60);
    expect(last()).toMatchObject({ who: "a", since: 9_960 });
  });

  it("nobody waits for one whose lists the relay never gives; a new socket asks again", () => {
    const { lists, here, pass, last, answer } = reader();
    here("a", "b");
    for (let i = 0; i < 200 && last().who === "a"; i++) {
      pass(15);
    }
    expect(last()).toMatchObject({ who: "b", since: undefined });
    answer();
    lists.disconnected();
    lists.ask();
    expect(last()).toMatchObject({ who: "a", since: undefined });
  });

  it("a cut answer about changes is made up for by reading whole, once", () => {
    const { lists, here, last, answer } = reader(1);
    here("a");
    answer();
    for (const since of [9_900, undefined, 9_900]) {
      expect(last()).toMatchObject({ who: "a", since });
      lists.onEvent(last().id, {});
      answer();
    }
    expect(last().since).toBe(9_900);
  });
});
