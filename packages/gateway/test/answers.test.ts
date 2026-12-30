/** Answers of outside relays that are long, late, without an end or refused (GUIDE §1.14). */
import { unixNow } from "@nostr-push/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import type { SubscriptionRow } from "../src/db.ts";
import { type Harness, sleep, waitFor } from "./support/harness.ts";
import { asked, listOf, mention, on, outsideWorld, type Person } from "./support/outside.ts";
import type { TestRelay } from "./support/relay.ts";

const world = outsideWorld();
const { relay, person, at, covered, told } = world;
let h: Harness;
/** Seconds the gateway's clock is ahead. */
let later: number;
const opts = { now: () => unixNow() + later };
beforeEach(() => {
  h = world.h;
  later = 0;
});

/** One person in a question, and answers cut at `max` posts. */
const alone = (max: number, over: ConfigInput = {}): ConfigInput =>
  on({
    reqPlanning: { maxPubkeysPerFilter: 1, limits: { "*": { max_filters: 1, max_limit: max } } },
    ...over,
    timing: { reqTimeoutSeconds: 1, burstLimit: 10000, ...over.timing },
  });
const people = async (n: number, r: TestRelay) => {
  const out: Person[] = [];
  for (let i = 0; i < n; i++) {
    out.push(await person([r]));
    await covered(out[i] as Person, r);
  }
  return out;
};
const missed = (p: Person, r: TestRelay, n: number, from = unixNow()) => {
  const posts = Array.from({ length: n }, (_, i) => mention(p, `missed ${i}`, from + i));
  posts.forEach((e) => void r.store(e));
  return posts;
};
const seen = (p: Person, posts: { id: string }[]) =>
  posts.filter((e) => h.gateway.store.isSeen(p.id, e.id)).length;

describe("an answer", () => {
  it("that takes longer than a question may is read to its end, and asked for once", async () => {
    const r = await relay();
    const over = alone(10000, { guest: { floodSeconds: 2 } });
    await h.start(over);
    const all = await people(3, r);
    await h.gateway.stop();
    const now = unixNow();
    const posts = all.map((p) =>
      Array.from({ length: 900 }, (_, i) => mention(p, `missed ${i}`, now)),
    );
    posts.flat().forEach((e) => void r.store(e));
    const before = r.reqs.length;
    await h.start(over);
    const from = performance.now();
    for (const p of all) {
      const { store } = h.gateway;
      const state = () =>
        h.gateway.diagnostics(store.getSubscription(p.id) as SubscriptionRow).relays[0]?.state;
      await waitFor(() => state()?.public === "caught-up", 25000, "caught up again");
    }
    // Otherwise this shows nothing.
    expect(performance.now() - from).toBeGreaterThan(1500);
    expect(r.reqs.slice(before).filter((q) => q.subId.startsWith("ra:"))).toHaveLength(3);
    expect(r.connections).toBe(2);
    expect(all.map((p, i) => seen(p, posts[i] ?? []))).toEqual([900, 900, 900]);
  }, 60000);

  it("with more posts than may come at once is read slowly, and to its end as well", async () => {
    const r = await relay();
    const guest = { answeredEvents: 100, eventsPerSecond: 100, floodSeconds: 2 };
    const over = alone(10000, { guest });
    await h.start(over);
    const [anna] = (await people(1, r)) as [Person];
    await h.gateway.stop();
    const now = unixNow();
    const posts = Array.from({ length: 500 }, (_, i) => mention(anna, `missed ${i}`, now));
    posts.forEach((e) => void r.store(e));
    const before = r.reqs.length;
    await h.start(over);
    const from = performance.now();
    await waitFor(() => seen(anna, posts) === 500, 20000, "all posts");
    await covered(anna, r);
    expect(performance.now() - from).toBeGreaterThan(2000);
    expect(r.reqs.slice(before).filter((q) => q.subId.startsWith("ra:"))).toHaveLength(1);
    expect(r.connections).toBe(2);
  }, 30000);

  it("that comes after its question was given up is no flood", async () => {
    const r = await relay();
    const over = alone(10000);
    await h.start(over);
    const [anna] = (await people(1, r)) as [Person];
    await h.gateway.stop();
    const now = unixNow();
    for (let i = 0; i < 600; i++) {
      r.store(mention(anna, `missed ${i}`, now));
    }
    r.holdReqs = (id) => id.startsWith("ra:");
    await h.start(over);
    await waitFor(() => r.held.length === 1);
    r.holdReqs = undefined;
    // Silent for a second, and asked again.
    await covered(anna, r);
    r.releaseHeld();
    const fresh = mention(anna, "just now");
    r.publish(fresh);
    await waitFor(() => seen(anna, [fresh]) === 1, 2000, "the new one");
    expect(h.gateway.metricsText()).toContain(
      'nostr_push_outside_events_dropped_total{reason="late"} 600',
    );
  });

  it("that never ends brings no more in the long run than a relay may", async () => {
    const r = await relay();
    await h.start(alone(10000, { guest: { answeredEvents: 100, floodSeconds: 2 } }));
    r.eoseDelayMs = 3_600_000;
    const anna = await person([r]);
    await waitFor(() => asked(r).length === 1);
    const posts = Array.from({ length: 1600 }, (_, i) =>
      mention(anna, `endless ${i} ${"x".repeat(2000)}`),
    );
    const from = performance.now();
    for (let i = 0; i < posts.length; i += 40) {
      for (const e of posts.slice(i, i + 40)) {
        r.force(e, (id) => id.startsWith("ra:"));
      }
      await sleep(100);
    }
    const seconds = (performance.now() - from) / 1000;
    const { checks } = h.gateway.verifier;
    expect(checks).toBeGreaterThan(100);
    // A hundred at once, fifty a second, and what one read of the socket brings.
    expect(checks).toBeLessThan(100 + 50 * seconds + 150);
  }, 20000);
});

describe("while a relay is left alone after a refusal", () => {
  it("the rest of a cut answer waits too, and nothing new is asked", async () => {
    const r = await relay();
    const over = alone(5, { timing: { reqTimeoutSeconds: 5 } });
    await h.start(over, opts);
    const all = await people(5, r);
    await h.gateway.stop();
    const from = unixNow() + 1;
    const posts = all.map((p) => missed(p, r, 20, from));
    later = 60;
    // Refused three times in a row, so the next wait is four minutes or five.
    const before = r.agents.length;
    r.refuse = { status: 403 };
    await h.start(over, opts);
    for (const [i, wait] of [40, 80, 160].entries()) {
      await waitFor(() => r.agents.length === before + i + 1);
      await waitFor(() => h.logs.filter((l) => l.includes("left alone")).length === i + 1);
      r.refuse = i === 2 ? undefined : r.refuse;
      later += wait;
    }
    r.maxLimit = 5;
    r.holdReqs = (id) => id.startsWith("pg:");
    await waitFor(() => r.held.length === 3, 8000, "three pages asked for");
    r.closeSubs("pg:", "rate-limited: slow down");
    await waitFor(() => h.logs.filter((l) => l.includes("left alone")).length === 4);
    const asked = r.reqs.length;
    // Longer than a page waits for a place.
    later += 130;
    await sleep(2500);
    expect(r.reqs.slice(asked).map((q) => q.subId)).toEqual([]);
    expect(all.map((p) => h.gateway.store.getGap(p.id))).toEqual(all.map(() => null));

    r.holdReqs = undefined;
    later += 200;
    await waitFor(() => all.every((p, i) => seen(p, posts[i] ?? []) === 20), 20000, "all posts");
    expect(all.map((p) => h.gateway.store.getGap(p.id))).toEqual(all.map(() => null));
  }, 60000);

  it("not even whether it is there, and who is still read there is told at once", async () => {
    const r = await relay();
    await h.start(alone(100), opts);
    const [anna, ben] = (await people(2, r)) as [Person, Person];
    r.closeSubsWhere(
      (_, [f]) => (f?.["#p"] as string[] | undefined)?.includes(anna.pk) === true,
      "rate-limited: slow down",
    );
    await waitFor(async () => (await at(anna, r))?.state.public === "rejected");
    const before = r.reqs.length;
    // As long as a relay may be silent, and more.
    await sleep(4500);
    expect(r.reqs.slice(before).map((q) => q.subId)).toEqual([]);
    expect((await at(ben, r))?.state.public).toBe("caught-up");
    const e = mention(ben);
    r.publish(e);
    await waitFor(() => told(ben).includes(e.id));
    expect(r.connections).toBe(1);
  });
});

it("a relay that refuses only the question for messages goes on with everybody's posts", async () => {
  const r = await relay();
  const forMessages = (f: { kinds?: number[] }[]) => f.some((x) => x.kinds?.includes(1059));
  const messages = () => r.reqs.filter((q) => forMessages(q.filters)).length;
  r.refuseReq = (_, f) =>
    forMessages(f) ? "restricted: messages are for their recipient" : undefined;
  await h.start(on({ externalDm: true, timing: { reqTimeoutSeconds: 1 } }), opts);
  const anna = await person([r], {
    preferences: { categories: ["mention", "dm"], public_mute_list: false },
    relays: { nip65_read: true, dm_relays: true },
  });
  const lists = [listOf(anna.sk, [r], unixNow(), 10050)];
  await h.bearer(anna.token, "POST", `/subscriptions/${anna.id}/lists`, { lists });
  const refused = {
    state: { public: "caught-up", dm: "rejected" },
    message: "restricted: messages are for their recipient",
  };
  await waitFor(async () => (await at(anna, r))?.state.dm === "rejected");
  await covered(anna, r);
  const ben = await person([r]);
  await covered(ben, r);
  r.dropConnections();
  await waitFor(() => r.connections === 2);
  await covered(anna, r);
  await covered(ben, r);
  expect(await at(anna, r)).toMatchObject(refused);
  await sleep(1500);
  expect(messages()).toBe(1);
  // Asked once more when that wait is over, and then again after twice as long.
  later = 40;
  await waitFor(() => messages() === 2);
  await sleep(1500);
  later = 80;
  await sleep(1500);
  expect(messages()).toBe(2);
  expect(await at(anna, r)).toMatchObject(refused);
});
