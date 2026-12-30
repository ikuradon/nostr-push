/** A gateway that reads relays it does not belong to (`WATCH_EXTERNAL`, GUIDE §1.14). */
import {
  type Diagnostics,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  type Settings,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";
import { TestRelay } from "./support/relay.ts";

const { bob } = TEST_SECRET_KEYS;

let h: Harness;
let relays: TestRelay[];
beforeEach(async () => {
  h = await createHarness();
  relays = [];
});
afterEach(async () => {
  await h.close();
  await Promise.all(relays.map((r) => r.stop()));
});

const relay = async (): Promise<TestRelay> => {
  const r = new TestRelay();
  await r.start();
  relays.push(r);
  return r;
};

const on = (over: ConfigInput = {}): ConfigInput => ({
  attachedRelays: [],
  watchExternal: true,
  ...over,
});

const listOf = (
  sk: Uint8Array,
  urls: (TestRelay | string)[],
  at = unixNow(),
  kind = 10002,
): NostrEvent =>
  finalizeEvent(
    {
      kind,
      created_at: at,
      tags: urls.map((r) => [kind === 10002 ? "r" : "relay", typeof r === "string" ? r : r.url]),
      content: "",
    },
    sk,
  );

interface Person extends Settings {
  token: string;
  sk: Uint8Array;
  pk: string;
  device: string;
}
let count = 0;
/** Somebody who has the relays of their own list read. */
const person = async (
  urls: (TestRelay | string)[],
  extra: Record<string, unknown> = {},
): Promise<Person> => {
  const sk = generateSecretKey();
  const device = `phone${++count}`;
  const s = await h.subscribe(sk, await h.push.device(device), {
    preferences: { categories: ["reply", "mention"], public_mute_list: false },
    relays: { nip65_read: true },
    lists: [listOf(sk, urls)],
    ...extra,
  });
  return { ...s, sk, pk: getPublicKey(sk), device };
};

const diagnostics = async (p: Person): Promise<Diagnostics> =>
  (await h.bearer(p.token, "GET", `/subscriptions/${p.id}/relays`)).body as never;
const at = async (p: Person, r: TestRelay) =>
  (await diagnostics(p)).relays.find((o) => o.url === r.url);
const covered = (p: Person, r: TestRelay) =>
  waitFor(async () => (await at(p, r))?.state.public === "caught-up", 8000, "caught up");

const told = (p: Person) => h.push.for(p.device).map((x) => x.id);
const mention = (p: Person, content = "hello", when = unixNow()) =>
  note(bob, [["p", p.pk]], content, when);
/** The people that open questions of a relay name. */
const asked = (r: TestRelay): string[] =>
  r
    .openSubs()
    .flatMap((c) => c.subs)
    .flatMap((s) => s.filters)
    .flatMap((f) => (f["#p"] as string[] | undefined) ?? []);

describe("who is read where", () => {
  it("two people with overlapping lists cost one connection each relay, and an event on three is one push", async () => {
    const [a, b, c] = [await relay(), await relay(), await relay()];
    await h.start(on());
    const anna = await person([a, b, c]);
    const ben = await person([b, c]);
    for (const [p, rs] of [
      [anna, [a, b, c]],
      [ben, [b, c]],
    ] as const) {
      for (const r of rs) {
        await covered(p, r);
      }
      expect((await diagnostics(p)).readiness.public).toBe("ok");
    }
    expect([a, b, c].map((r) => r.connections)).toEqual([1, 1, 1]);
    expect(asked(a)).toEqual([anna.pk]);
    expect(new Set(asked(b))).toEqual(new Set([anna.pk, ben.pk]));

    const e = mention(anna, "to be read everywhere");
    [a, b, c].forEach((r) => void r.publish(e));
    await waitFor(() => told(anna).length > 0);
    await sleep(300);
    expect(told(anna)).toEqual([e.id]);
    // Read without a sign-in, so the push may show it.
    expect(h.push.for(anna.device)[0]).toMatchObject({
      from: getPublicKey(bob),
      preview: "to be read everywhere",
    });
    expect(h.gateway.verifier.checks).toBe(1);
    // They all asked for a sign-in, and none got one.
    expect([a, b, c].map((r) => r.auths)).toEqual([0, 0, 0]);
  });

  it("a forged event with the id of a real one does not swallow it", async () => {
    const [bad, good] = [await relay(), await relay()];
    await h.start(on());
    const anna = await person([bad, good]);
    await covered(anna, bad);
    await covered(anna, good);
    const real = mention(anna, "the real one");
    bad.force({ ...real, content: "a forged one" });
    bad.force({ ...real, sig: "00".repeat(64) });
    await sleep(200);
    expect(told(anna)).toEqual([]);
    good.publish(real);
    await waitFor(() => told(anna).length === 1);
    expect(h.push.for(anna.device)[0]).toMatchObject({ id: real.id, preview: "the real one" });
  });

  it("nothing is asked for somebody whose client did not turn it on, until it does, and again after", async () => {
    const [own, common] = [await relay(), await relay()];
    await h.start(on({ fallbackRelays: [common.url] }));
    const anna = await person([own], { relays: { attached: true } });
    await sleep(400);
    expect([own.connections, common.connections]).toEqual([0, 0]);

    const set = async (generation: number, relays: Record<string, unknown>) =>
      expect(
        (await h.nip98(anna.sk, "PATCH", `/subscriptions/${anna.id}`, { generation, relays }))
          .status,
      ).toBe(200);
    await set(2, { fallback: true });
    await covered(anna, common);
    expect(own.connections).toBe(0);
    expect((await at(anna, common))?.sources).toEqual(["fallback"]);

    await set(3, { nip65_read: true });
    await waitFor(() => asked(common).length === 0);
    await covered(anna, own);
    expect(asked(own)).toEqual([anna.pk]);
  });

  it("with six relays read of a longer list, the others are named as not covered, with the reason", async () => {
    const eight = await Promise.all(Array.from({ length: 8 }, relay));
    await h.start(on());
    const anna = await person(eight);
    for (const r of eight.slice(0, 6)) {
      await covered(anna, r);
    }
    for (const r of eight.slice(6)) {
      expect(await at(anna, r)).toEqual({
        url: r.url,
        sources: ["nip65_read"],
        state: { public: "not-covered" },
        message: "this server watches the first 6 relays of a list",
      });
      expect(r.connections).toBe(0);
    }
    expect((await diagnostics(anna)).readiness.public).toBe("degraded");
  });

  it("logs name no relay of a user", async () => {
    const own = await relay();
    await h.start(on());
    const anna = await person([own]);
    await covered(anna, own);
    own.publish(mention(anna));
    await waitFor(() => told(anna).length === 1);
    own.dropConnections();
    await waitFor(() => own.connections === 2);
    const all = h.logs.join("\n") + h.gateway.metricsText();
    expect(all).toContain("external");
    expect(all).not.toContain(`:${own.port}`);
    expect(all).not.toContain(anna.pk);
  });
});

describe("what a relay can see", () => {
  it("one of two sets of kinds, and nothing when settings change within it", async () => {
    const r = await relay();
    await h.start(on());
    const kinds = () =>
      r.reqs.filter((q) => q.subId.startsWith("ra:")).map((q) => q.filters.map((f) => f.kinds));
    const quiet = await person([r]);
    await covered(quiet, r);
    const prefs = (categories: string[], generation: number) =>
      h.nip98(quiet.sk, "PATCH", `/subscriptions/${quiet.id}`, {
        generation,
        preferences: { categories, public_mute_list: false },
      });
    await prefs(["reply"], 2);
    expect(kinds()).toEqual([[[1, 1111, 30023]]]);
    await prefs(["reply", "reaction"], 3);
    await waitFor(() => kinds().length === 2);
    expect(kinds()[1]).toEqual([[1, 6, 7, 16, 1111, 30023]]);
    await covered(quiet, r);
    // A mention is asked for and sorted out here.
    r.publish(
      note(
        bob,
        [
          ["p", quiet.pk],
          ["p", getPublicKey(bob)],
        ],
        "not answered to them",
      ),
    );
    r.publish(note(bob, [["p", quiet.pk]], "+", unixNow(), 7));
    await waitFor(() => told(quiet).length === 1);
    await sleep(200);
    expect(h.push.for(quiet.device).map((x) => x.category)).toEqual(["reaction"]);
  });
});

describe("a list changes", () => {
  it("the new relay first, then the old one goes, and its connection a while later", async () => {
    const [old, next] = [await relay(), await relay()];
    next.holdReqs = (id) => id.startsWith("ra:");
    await h.start(on({ timing: { outsideLingerSeconds: 1 } }));
    const anna = await person([old]);
    await covered(anna, old);
    const lists = [listOf(anna.sk, [next], unixNow() + 1)];
    expect(
      (await h.bearer(anna.token, "POST", `/subscriptions/${anna.id}/lists`, { lists })).status,
    ).toBe(204);
    await waitFor(() => next.held.length === 1);
    const between = mention(anna, "on the old one only");
    old.publish(between);
    await waitFor(() => told(anna).includes(between.id));
    expect((await diagnostics(anna)).relays.map((r) => r.url)).toEqual([next.url]);

    next.holdReqs = undefined;
    next.releaseHeld();
    await waitFor(() => asked(old).length === 0);
    await covered(anna, next);
    await waitFor(() => old.openConnections === 0);
    expect(h.gateway.store.getGap(anna.id)).toBeNull();
  });

  it("a newer list on a relay that is read counts, asked for in one question for everybody", async () => {
    const [old, next] = [await relay(), await relay()];
    let day = 0;
    await h.start(on(), { now: () => unixNow() + day });
    const [anna, ben] = [await person([old]), await person([old])];
    await covered(anna, old);
    await covered(ben, old);
    await sleep(100);
    const questions = () => old.reqs.filter((r) => r.subId.startsWith("ls:"));
    const before = questions().length;
    old.store(listOf(anna.sk, [old, next], unixNow() + 5));
    await sleep(1200);
    expect([questions().length, next.connections]).toEqual([before, 0]);
    // Once a day.
    day = 86400;
    h.gateway.relays.outside[0]?.anon.reconnect();
    await covered(anna, next);
    const [question] = questions().slice(before);
    expect(question?.filters).toHaveLength(1);
    expect(new Set(question?.filters[0]?.authors)).toEqual(new Set([anna.pk, ben.pk]));
    expect(question?.filters[0]?.kinds).toEqual([10002]);
  });
});

describe("coming back", () => {
  it("what came while the gateway was down is told once, and nothing from before the registration", async () => {
    const [a, b] = [await relay(), await relay()];
    await h.start(on());
    const old = note(bob, [["p", getPublicKey(bob)]], "unrelated");
    a.store(old);
    const anna = await person([a, b]);
    await covered(anna, a);
    await covered(anna, b);
    await h.gateway.stop();
    const missed = mention(anna, "missed");
    a.store(missed);
    b.store(missed);
    await h.start(on());
    await covered(anna, a);
    await covered(anna, b);
    await waitFor(() => told(anna).length === 1);
    await sleep(200);
    expect(told(anna)).toEqual([missed.id]);
  });

  it("20 relays at once after a start, the operator's first, then the one most people want", async () => {
    const many = await Promise.all(Array.from({ length: 24 }, relay));
    const [common, popular] = [await relay(), await relay()];
    const over = on({ fallbackRelays: [common.url], limits: { max_read_relays: 30 } });
    await h.start(over);
    const anna = await person([...many, popular], {
      relays: { nip65_read: true, fallback: true },
    });
    const ben = await person([popular]);
    await covered(ben, popular);
    for (const r of [...many, common]) {
      await covered(anna, r);
    }
    await h.gateway.stop();
    const all = [...many, common, popular];
    const before = all.map((r) => r.connections);
    for (const r of all) {
      r.holdReqs = (id) => id.startsWith("ra:");
    }
    await h.start(over);
    const back = () => all.filter((r, i) => r.connections > (before[i] as number));
    await waitFor(() => back().length === 20);
    await sleep(600);
    expect(back()).toHaveLength(20);
    expect(back()).toContain(common);
    expect(back()).toContain(popular);
    for (const r of all) {
      r.holdReqs = undefined;
      r.releaseHeld();
    }
    for (const r of [...many, common, popular]) {
      await covered(anna, r);
    }
  });
});

describe("no room", () => {
  it("at the cap of relays a later one waits, with the reason, for a place; the one more people want first", async () => {
    const [a, b, c, d] = [await relay(), await relay(), await relay(), await relay()];
    await h.start(on({ maxExternalRelays: 2 }));
    const anna = await person([a]);
    const ben = await person([b]);
    await covered(anna, a);
    await covered(ben, b);
    const carl = await person([c]);
    const dora = [await person([d]), await person([d])] as const;
    await waitFor(async () => (await at(carl, c))?.state.public === "not-covered");
    expect(await at(carl, c)).toEqual({
      url: c.url,
      sources: ["nip65_read"],
      state: { public: "not-covered" },
      message: "this server watches enough relays",
    });
    expect((await diagnostics(carl)).readiness.public).toBe("none");
    const waited = mention(dora[0], "written while they waited");
    d.store(waited);

    // Its connection would linger, but others wait.
    expect((await h.bearer(ben.token, "DELETE", `/subscriptions/${ben.id}`)).status).toBe(204);
    await covered(dora[0], d);
    await waitFor(() => told(dora[0]).includes(waited.id));
    expect(c.connections).toBe(0);
    await h.bearer(anna.token, "DELETE", `/subscriptions/${anna.id}`);
    await covered(carl, c);
  });

  it("at a full relay a later person waits, with the reason, and nobody loses their place to them", async () => {
    const r = await relay();
    // Six subscriptions, five of them kept free, and one person in a question.
    r.nip11 = { limitation: { max_subscriptions: 6, max_filters: 1 } };
    const over = on({
      timing: { reqTimeoutSeconds: 1 },
      reqPlanning: {
        maxPubkeysPerFilter: 1,
        limits: { "*": { max_subscriptions: 6, max_filters: 1 } },
      },
    });
    await h.start(over);
    const anna = await person([r]);
    await covered(anna, r);
    const ben = await person([r]);
    const waits = {
      url: r.url,
      sources: ["nip65_read"],
      state: { public: "not-covered" },
      message: "this server has no room for more people at this relay",
    };
    await waitFor(async () => (await at(ben, r))?.state.public === "not-covered");
    expect(await at(ben, r)).toEqual(waits);

    // Refused for a while: her place is kept until the next try.
    r.closeSubs("ra:", "rate-limited: slow down");
    const carl = await person([r]);
    await sleep(300);
    expect(asked(r)).toEqual([]);
    await covered(anna, r);
    // Reconnected, and restarted.
    r.dropConnections();
    await waitFor(() => r.connections === 2);
    await covered(anna, r);
    await h.restart(over);
    await covered(anna, r);
    expect(asked(r)).toEqual([anna.pk]);
    expect(await at(ben, r)).toEqual(waits);
    expect(await at(carl, r)).toEqual(waits);

    const waited = mention(ben, "written while he waited");
    r.store(waited);
    await h.bearer(anna.token, "DELETE", `/subscriptions/${anna.id}`);
    await covered(ben, r);
    await waitFor(() => told(ben).includes(waited.id));
    expect(h.gateway.store.getGap(ben.id)).toBeNull();
  });
});

describe("messages", () => {
  const wrapTo = (p: Person) =>
    note(generateSecretKey(), [["p", p.pk]], "sealed", unixNow() - 1000, 1059);
  const wantsMessages = async (r: TestRelay) => {
    const sk = generateSecretKey();
    const device = `phone${++count}`;
    const s = await h.subscribe(sk, await h.push.device(device), {
      preferences: { categories: ["dm"], public_mute_list: false },
      relays: { dm_relays: true },
      lists: [listOf(sk, [r], unixNow(), 10050)],
    });
    return { ...s, sk, pk: getPublicKey(sk), device } as Person;
  };

  it("are not offered unless the operator turns them on", async () => {
    const r = await relay();
    await h.start(on());
    expect(h.gateway.metadata().preferences.categories).not.toContain("dm");
    const sk = generateSecretKey();
    const create = async (extra: Record<string, unknown>) => {
      const device = await h.push.device(`x${++count}`);
      return h.nip98(sk, "POST", "/subscriptions", {
        endpoint: device.endpoint,
        keys: device.keys,
        vapid_public_key: h.vapid.publicKey,
        lists: [listOf(sk, [r], unixNow(), 10050)],
        ...extra,
      });
    };
    const refused = await create({ preferences: { categories: ["dm"] } });
    expect([refused.status, refused.body?.error]).toEqual([400, "preference"]);
    const without = await create({ relays: { dm_relays: true } });
    expect([without.status, without.body?.unsupported]).toEqual([201, ["dm_relays"]]);
    await sleep(300);
    expect(r.connections).toBe(0);
  });

  it("count as covered only once one came, never by silence", async () => {
    const open = await relay();
    open.noChallenge = true;
    await h.start(on({ externalDm: true }));
    expect(h.gateway.metadata().preferences.categories).toContain("dm");
    const anna = await wantsMessages(open);
    const state = async () => {
      const d = await diagnostics(anna);
      return [d.relays[0]?.state.dm, d.readiness.dm];
    };
    await waitFor(async () => (await state())[0] === "unverified");
    expect(await state()).toEqual(["unverified", "none"]);
    const wrap = wrapTo(anna);
    open.publish(wrap);
    await waitFor(() => told(anna).length === 1);
    expect(h.push.for(anna.device)[0]).toMatchObject({ id: wrap.id, category: "dm" });
    expect(h.push.for(anna.device)[0]).not.toHaveProperty("from");
    expect(await state()).toEqual(["caught-up", "ok"]);
  });

  it("a relay that asks for a sign-in gets none, and says so in the diagnostics", async () => {
    const [challenges, refuses] = [await relay(), await relay()];
    refuses.authRequiredForAll = true;
    await h.start(on({ externalDm: true }));
    for (const r of [challenges, refuses]) {
      const p = await wantsMessages(r);
      r.publish(wrapTo(p));
      await waitFor(async () => (await at(p, r))?.state.dm === "auth-required");
      expect((await diagnostics(p)).readiness.dm).toBe("none");
      expect(told(p)).toEqual([]);
      expect(r.auths).toBe(0);
    }
  });
});

describe("the gateway itself", () => {
  it("says what it does, and stays healthy when every outside relay is gone", async () => {
    const [common, own] = [await relay(), await relay()];
    await h.start(on({ fallbackRelays: [common.url] }));
    expect(h.gateway.metadata()).toMatchObject({
      watches_external: true,
      attached_relays: [],
      fallback_relays: [common.url],
      limits: { max_read_relays: 6, max_extra_relays: 0 },
    });
    const anna = await person([own], { relays: { nip65_read: true, fallback: true } });
    await covered(anna, common);
    await covered(anna, own);
    await Promise.all([common.stop(), own.stop()]);
    await waitFor(async () => (await at(anna, own))?.state.public === "disconnected");
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`);
    expect(res.status).toBe(200);
    expect(h.gateway.metricsText()).toContain('nostr_push_outside_relays{state="disconnected"} 2');
  });

  it("beside an attached relay: that one is read as before, also where a user's list names it", async () => {
    const own = await relay();
    await h.start(on({ attachedRelays: [h.relay.url] }));
    const anna = await person([h.relay, own], { relays: { attached: true, nip65_read: true } });
    await covered(anna, own);
    await h.ready();
    expect((await diagnostics(anna)).relays).toMatchObject([
      { url: h.relay.url, sources: ["attached", "nip65_read"], state: { public: "caught-up" } },
      { url: own.url, sources: ["nip65_read"], state: { public: "caught-up" } },
    ]);
    expect(h.relay.connections).toBe(2);
    expect(h.relay.auths).toBe(1);
    expect(own.auths).toBe(0);
  });

  it("turned off again it keeps what is stored and says that it is not offered", async () => {
    const own = await relay();
    await h.start(on());
    const anna = await person([own]);
    await covered(anna, own);
    await h.restart({});
    const { body } = await h.nip98(anna.sk, "GET", `/subscriptions/${anna.id}`);
    expect(body).toMatchObject({ relays: { nip65_read: true }, unsupported: ["nip65_read"] });
    await sleep(300);
    expect(own.connections).toBe(1);
  });
});
