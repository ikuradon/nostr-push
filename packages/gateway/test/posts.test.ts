/** Posts of chosen people (`post`, NIP-WP "Preferences", GUIDE §1.16), over HTTP and a relay. */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type Diagnostics,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  type Settings,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import type { ConfigInput } from "../src/config.ts";
import { databaseFiles, type SubscriptionRow } from "../src/db.ts";
import { deliveryClass } from "../src/intake.ts";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";
import { on, outsideWorld, type Person } from "./support/outside.ts";
import type { TestRelay } from "./support/relay.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const B = TEST_PUBKEYS.bob;
const C = TEST_PUBKEYS.carol;

interface Phone extends Settings {
  token: string;
  name: string;
}

/** The questions for posts that are open at a relay, with whom each names. */
const questions = (r: TestRelay) =>
  r
    .openSubs()
    .flatMap((c) => c.subs)
    .filter((s) => s.subId.startsWith("po:"))
    .map((s) => s.filters.map((f) => [...(f.authors ?? [])].sort()));

describe("at the gateway's own relay", () => {
  let h: Harness;
  /** Seconds the gateway's clock is behind the world's: what is named then was named before a post of now. */
  let behind = 0;
  const opts = { now: () => unixNow() - behind };
  const start = (over: ConfigInput = {}) => h.start({ posts: true, ...over }, opts);
  beforeEach(async () => {
    h = await createHarness();
    behind = 0;
  });
  afterEach(async () => {
    await h.close();
  });

  const phone = async (
    name: string,
    preferences: Record<string, unknown> = {},
    sk = alice,
  ): Promise<Phone> => {
    const s = await h.subscribe(sk, await h.push.device(name), {
      preferences: { categories: ["post"], ...preferences },
    });
    return { ...s, name };
  };
  const name = (p: Phone, authors: string[], more: Record<string, unknown> = {}) =>
    h.bearer(p.token, "PUT", `/subscriptions/${p.id}/authors`, { authors, ...more });
  const settings = async (p: Phone, sk = alice) =>
    (await h.nip98(sk, "GET", `/subscriptions/${p.id}`)).body as unknown as Settings;
  const change = async (p: Phone, categories: string[]) =>
    h.nip98(alice, "PATCH", `/subscriptions/${p.id}`, {
      generation: (await settings(p)).generation + 1,
      preferences: { categories },
    });
  const diagnostics = async (p: Phone): Promise<Diagnostics> =>
    (await h.bearer(p.token, "GET", `/subscriptions/${p.id}/relays`)).body as never;
  const reading = async (...phones: Phone[]) => {
    await h.ready();
    for (const p of phones) {
      await waitFor(async () => (await diagnostics(p)).readiness.post === "ok", 8000, p.name);
    }
  };
  /** What a phone rang for: which event as what. */
  const said = (p: Phone) => Object.fromEntries(h.push.for(p.name).map((x) => [x.id, x.category]));
  /** Everything that was published before has been told or left. */
  const told = async (p: Phone): Promise<void> => {
    const last = note(bob, [], `the last one ${randomBytes(4).toString("hex")}`);
    h.relay.publish(last);
    await waitFor(() => h.push.for(p.name).some((x) => x.id === last.id), 8000, "the last post");
    await waitFor(() => h.gateway.store.queueDepth() === 0);
    h.push.deliveries.splice(
      h.push.deliveries.findIndex((d) => d.device === p.name && d.payload.id === last.id),
      1,
    );
  };

  it("something new rings, with who and what, and answers and reposts only when asked for", async () => {
    behind = 60;
    await start();
    const p = await phone("phone");
    expect((await name(p, [B])).status).toBe(204);
    await reading(p);

    const post = note(bob, [], "good morning");
    const article = note(bob, [["title", "On relays"]], "long", unixNow(), 30023);
    const reply = note(bob, [["e", "1".repeat(64), "", "reply", C]], "no");
    const comment = note(bob, [["e", "2".repeat(64), "", C]], "no", unixNow() - 5, 1111);
    const repost = note(bob, [["e", "3".repeat(64)]], "", unixNow() - 5, 6);
    const reaction = note(bob, [["e", "4".repeat(64)]], "+", unixNow(), 7);
    for (const e of [post, article, reply, comment, repost, reaction, note(carol, [], "hello")]) {
      h.relay.publish(e);
    }
    await told(p);
    expect(said(p)).toEqual({ [post.id]: "post", [article.id]: "post" });
    expect(h.push.for("phone").find((x) => x.id === post.id)).toEqual({
      v: 1,
      to: A,
      sub: p.id,
      id: post.id,
      relay: h.relay.url,
      kind: 1,
      category: "post",
      created_at: post.created_at,
      from: B,
      preview: "good morning",
    });
    expect(deliveryClass("post")).toEqual({ ttl: 86400, urgency: "normal" });

    behind = 0;
    await name(p, [B], { replies: true });
    // Asked for since then, and not before.
    const second = note(bob, [["e", "1".repeat(64), "", "reply", C]], "yes", unixNow() + 1);
    const again = note(bob, [["e", "3".repeat(64)]], "", unixNow() + 1, 6);
    await waitFor(() => h.relay.reqs.some((r) => r.filters.some((f) => f.kinds?.includes(1111))));
    h.relay.publish(second);
    h.relay.publish(again);
    await told(p);
    expect(Object.keys(said(p)).sort()).toEqual([post.id, article.id, second.id].sort());
    await name(p, [B], { reposts: true });
    const third = note(bob, [["k", "1"]], "", unixNow() + 1, 16);
    h.relay.publish(third);
    await told(p);
    expect(said(p)).toMatchObject({ [third.id]: "post" });
    expect(said(p)).not.toHaveProperty(again.id);
  });

  it("nobody hears of what was posted before they asked, a corrected article included", async () => {
    await start();
    const p = await phone("phone");
    const minutes = (n: number) => unixNow() - 60 * n;
    h.relay.store(note(bob, [], "ten minutes ago", minutes(10)));
    h.relay.store(note(bob, [], "from tomorrow", minutes(-1440)));
    await name(p, [B]);
    await reading(p);
    const published = (at: number) => ["published_at", String(at)];
    h.relay.publish(note(bob, [published(minutes(9999))], "corrected", unixNow(), 30023));
    h.relay.publish(note(bob, [], "late", minutes(5)));
    const article = note(bob, [published(unixNow() + 5)], "new", unixNow() + 1, 30023);
    h.relay.publish(article);
    await told(p);
    expect(said(p)).toEqual({ [article.id]: "post" });
    // They lost nothing that they were promised.
    expect((await diagnostics(p)).gap).toBeNull();
  });

  it("a person whom many name is asked for once, and never signed in", async () => {
    await start();
    const phones = [await phone("one"), await phone("two"), await phone("three", {}, carol)];
    for (const p of phones) {
      await name(p, [B]);
    }
    await reading(...phones);
    expect(questions(h.relay)).toEqual([[[B]]]);
    const asked = h.relay.reqs.length;
    // One more person of whom the relay is asked already: it need not know.
    const last = await phone("four", {}, generateSecretKey());
    await name(last, [B, B]);
    await reading(last);
    const since = h.relay.reqs.slice(asked).filter((r) => r.subId.startsWith("po:"));
    expect(since).toEqual([]);

    const post = note(bob, [], "good morning");
    h.relay.publish(post);
    await waitFor(() => h.push.deliveries.length === 4, 8000, "four phones");
    expect(new Set(h.push.deliveries.map((d) => d.payload.to)).size).toBe(3);
    const signedIn = h.relay.reqs.filter((r) => r.authed !== undefined);
    expect(signedIn.flatMap((r) => r.filters).filter((f) => f.authors)).toEqual([]);

    // Named by nobody any more, a person leaves the question.
    for (const p of [...phones, last]) {
      await name(p, []);
    }
    await waitFor(() => questions(h.relay).length === 0, 8000, "nobody is asked for");
    h.relay.publish(note(bob, [], "hello?"));
    await sleep(200);
    expect(h.push.deliveries).toHaveLength(4);
  });

  it("a post that names the user is what their settings make of it, by whichever question it comes", async () => {
    await start();
    const both = await phone("both", { categories: ["mention", "post"] });
    const only = await phone("only");
    const follows = await phone("follows", {
      categories: ["mention", "post"],
      from: "follows",
      public_mute_list: false,
    });
    const muted = await phone("muted", {
      categories: ["mention", "post"],
      mutes: { words: ["morning"] },
    });
    const without = await phone("without", { categories: ["reply"] });
    const phones = [both, only, follows, muted];
    for (const p of phones) {
      await name(p, [B]);
    }
    await reading(...phones);

    const direct = note(bob, [["p", A]], "good morning");
    h.relay.publish(direct);
    await told(both);
    // The question for posts brings it long after the others: they left it for this one, or told it.
    h.relay.holdReqs = (id) => id.startsWith("po:");
    h.relay.closeSubs("po:", "error: shutting down");
    const first = note(bob, [["p", A]], "good evening");
    h.relay.publish(first);
    await waitFor(() => h.push.for("both").length === 2, 8000, "a mention");
    await sleep(100);
    h.relay.holdReqs = undefined;
    h.relay.dropConnections();
    await reading(...phones);
    await told(both);

    expect(said(both)).toEqual({ [direct.id]: "mention", [first.id]: "mention" });
    expect(said(only)).toMatchObject({ [direct.id]: "post", [first.id]: "post" });
    expect(said(follows)).toMatchObject({ [direct.id]: "post", [first.id]: "post" });
    expect(said(muted)).toMatchObject({ [first.id]: "mention" });
    expect(said(muted)).not.toHaveProperty(direct.id);
    expect(said(without)).toEqual({});
    for (const p of phones) {
      const ids = h.push.for(p.name).map((x) => x.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("a relay that calls the gateway never makes a post ring, and does not use it up", async () => {
    await start();
    const p = await phone("phone");
    await name(p, [B]);
    const post = note(bob, [["p", A]], "good morning");
    const sub = h.gateway.store.getSubscription(p.id) as SubscriptionRow;
    const outcome = await h.gateway.intake.process(
      {
        sub,
        relay: "wss://calls.example.com/",
        group: "public",
        conn: "callback",
        isPublic: true,
        primary: false,
        phase: "live",
        checkpoint: undefined,
        receivedAt: unixNow(),
      },
      post,
    );
    expect(outcome).toBe("filtered");
    await reading(p);
    expect(said(p)).toEqual({});
    h.relay.publish(post);
    await waitFor(() => said(p)[post.id] === "post", 8000, "the same post, asked for");
  });

  it("the list belongs to the category: gone with it, counted for its owner and shown to nobody", async () => {
    await start({ metricsToken: "a-token-for-this-test" });
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    const metadata = (await res.json()) as Record<string, Record<string, unknown>>;
    expect(metadata.preferences?.opt_in_categories).toEqual(["quote", "post"]);
    expect(metadata.limits?.max_authors).toBe(50);

    const p = await phone("phone", { categories: ["mention"] });
    expect(p).not.toHaveProperty("author_count");
    expect(await name(p, [B])).toMatchObject({ status: 400, body: { error: "preference" } });
    expect((await change(p, ["mention", "post"])).body).toMatchObject({ author_count: 0 });
    expect((await name(p, [B, C, B])).status).toBe(204);
    expect(await settings(p)).toMatchObject({ author_count: 2 });
    await reading(p);

    const answers = [
      JSON.stringify(await settings(p)),
      JSON.stringify(await diagnostics(p)),
      h.gateway.metricsText(),
      h.logs.map((l) => JSON.stringify(l)).join("\n"),
    ];
    expect(h.gateway.metricsText()).toContain("nostr_push_post_authors 2\n");
    for (const text of answers) {
      expect(text).not.toContain(B);
      expect(text).not.toContain(C);
    }
    const onDisk = () =>
      databaseFiles(h.dbPath).some((f) => {
        try {
          return readFileSync(f).includes(B);
        } catch {
          return false;
        }
      });
    expect(onDisk()).toBe(true);
    // Another change leaves the list alone, one without the category ends it.
    await h.nip98(alice, "PATCH", `/subscriptions/${p.id}`, {
      generation: (await settings(p)).generation + 1,
      label: "my phone",
    });
    expect(await settings(p)).toMatchObject({ author_count: 2 });
    expect((await change(p, ["mention"])).body).not.toHaveProperty("author_count");
    expect(onDisk()).toBe(false);
    await waitFor(async () => (await diagnostics(p)).readiness.public === "ok");
    expect((await diagnostics(p)).readiness).not.toHaveProperty("post");
    expect(questions(h.relay)).toEqual([]);
    expect((await change(p, ["mention", "post"])).body).toMatchObject({ author_count: 0 });
  });

  it("an operator who offers it no longer asks for nobody, and can delete the lists", async () => {
    behind = 60;
    await start();
    const p = await phone("phone", { categories: ["mention", "post"] });
    await name(p, [B]);
    await reading(p);
    await h.gateway.stop();
    h.relay.store(note(bob, [], "while it was off", unixNow() - 5));
    await start({ posts: false });
    await h.ready();
    expect((await diagnostics(p)).readiness).toEqual({ public: "ok", dm: "off" });
    expect(await settings(p)).not.toHaveProperty("author_count");
    expect((await settings(p)).preferences.categories).toContain("post");
    expect(questions(h.relay)).toEqual([]);

    // On again, it begins from now on.
    await h.gateway.stop();
    behind = 0;
    await start();
    await reading(p);
    await told(p);
    expect(said(p)).toEqual({});
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l), env: {} };
    expect(runAdmin(["--db", h.dbPath, "clear-authors"], io)).toBe(0);
    expect(out).toEqual(['{"cleared":1}']);
    expect(await settings(p)).toMatchObject({ author_count: 0 });
  });

  it("takes as many names as it says, for each registration and for all, a few times a minute", async () => {
    await start({ maxAuthorsTotal: 3, limits: { max_authors: 2 } });
    const [one, two] = [await phone("one"), await phone("two")];
    const others = Array.from({ length: 3 }, () => getPublicKey(generateSecretKey()));
    expect(await name(one, others)).toMatchObject({ status: 400, body: { error: "too_many" } });
    expect(await name(one, ["B".repeat(64)])).toMatchObject({ status: 400 });
    expect(await h.bearer("wrong", "PUT", `/subscriptions/${one.id}/authors`, { authors: [] })) //
      .toMatchObject({ status: 401 });
    expect((await name(one, [B, C])).status).toBe(204);
    const full = await name(two, others.slice(0, 2));
    expect(full).toMatchObject({ status: 503, body: { error: "capacity" } });
    expect(full.headers.get("retry-after")).toBe("3600");
    expect(await settings(two)).toMatchObject({ author_count: 0 });
    // The same for somebody whom another has named, or a stranger could ask whether anybody did.
    expect(await name(two, [B, others[0] as string])).toMatchObject({ status: 503 });
    const openMetrics = async () =>
      (await fetch(`http://127.0.0.1:${h.gateway.port}/metrics`)).text();
    expect(await openMetrics()).toContain("nostr_push_post_authors 2\n");
    expect((await name(two, [B])).status).toBe(204);
    expect(await openMetrics()).toContain("nostr_push_post_authors 3\n");
    expect(await openMetrics()).not.toContain("nostr_push_post_authors_waiting");

    const codes = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await name(one, [B])).status);
    }
    expect(codes).toContain(429);
    expect(h.logs.join("\n")).not.toContain(others[0]);
  });

  it("what was posted while the gateway was away rings once it is back, and once only", async () => {
    await start();
    const p = await phone("phone");
    await name(p, [B]);
    await reading(p);
    const before = note(bob, [], "before");
    h.relay.publish(before);
    await waitFor(() => said(p)[before.id] === "post");
    await h.gateway.stop();
    const missed = note(bob, [], "missed");
    h.relay.store(missed);
    await start();
    await waitFor(() => said(p)[missed.id] === "post", 8000, "caught up");
    h.relay.dropConnections();
    const lost = note(bob, [], "while the line was down");
    h.relay.store(lost);
    await waitFor(() => said(p)[lost.id] === "post", 8000, "caught up again");
    expect(h.push.for("phone")).toHaveLength(3);
  });

  it("a relay that cuts its answers short is asked for the older posts too", async () => {
    await start();
    const p = await phone("phone");
    await name(p, [B, C]);
    await reading(p);
    await h.gateway.stop();
    h.relay.defaultLimit = 5;
    h.relay.maxLimit = 5;
    const missed = Array.from({ length: 12 }, (_, i) =>
      note(i % 3 ? bob : carol, [], `${i}`, unixNow() + i),
    );
    for (const e of missed) {
      h.relay.store(e);
    }
    await start({ reqPlanning: { limits: { [h.relay.url]: { max_limit: 5 } } } });
    await waitFor(() => h.push.for("phone").length === 12, 8000, "all of them");
    await reading(p);
    expect(new Set(Object.keys(said(p)))).toEqual(new Set(missed.map((e) => e.id)));
  });

  it("a post that could not be stored is asked for again", async () => {
    await start();
    const p = await phone("phone");
    await name(p, [B]);
    await reading(p);
    const { store } = h.gateway;
    const enqueue = store.enqueue;
    store.enqueue = () => {
      store.enqueue = enqueue;
      throw new Error("disk full");
    };
    const post = note(bob, [], "good morning");
    h.relay.publish(post);
    await waitFor(() => said(p)[post.id] === "post", 8000, "told after all");
    await reading(p);
    expect(h.push.for("phone")).toHaveLength(1);
  });

  it("a relay without room answers for the users themselves, and says so to who wants more", async () => {
    // One question for the posts to its users, one for their lists, a look now and then and a lookup.
    h.relay.maxSubs = 4;
    await start({
      dm: false,
      metricsToken: "a-token-for-this-test",
      reqPlanning: { limits: { [h.relay.url]: { max_subscriptions: 4 } } },
    });
    const p = await phone("phone", { categories: ["mention", "post"] });
    await name(p, [B]);
    await h.ready();
    const state = async () => (await diagnostics(p)).relays[0]?.state;
    await waitFor(async () => (await state())?.post === "not-covered", 8000, "no room");
    expect(await diagnostics(p)).toMatchObject({
      readiness: { public: "ok", dm: "off", post: "none" },
      relays: [
        {
          state: { public: "caught-up", post: "not-covered" },
          message: "this relay has no room for the question for new posts",
        },
      ],
    });
    expect(h.gateway.metricsText()).toContain("nostr_push_post_authors_waiting 1\n");
    expect(h.gateway.health().ok).toBe(true);
    expect(h.relay.refusedReqs).toBe(0);
    const direct = note(carol, [["p", A]], "hello");
    h.relay.publish(direct);
    await waitFor(() => said(p)[direct.id] === "mention");
  });

  it.each(["closed", "notice"] as const)(
    "where a relay takes fewer questions than it said, those for posts end first (%s)",
    async (mode) => {
      h.relay.subLimitMode = mode;
      await start({ dm: false, timing: { reqTimeoutSeconds: 1 } });
      const p = await phone("phone");
      await name(p, [B]);
      await reading(p);
      // As many as are open now, and then comes somebody whom posts are addressed to.
      h.relay.maxSubs = h.relay.openSubs().find((c) => c.subs.length > 0)?.subs.length;
      const q = await phone("other", { categories: ["reply"] }, carol);
      const readiness = async (o: Phone) => (await diagnostics(o)).readiness;
      await waitFor(async () => (await readiness(q)).public === "ok", 8000, "read for");
      await waitFor(async () => (await readiness(p)).post === "none", 8000, "no room");
      // The one for the users' own lists keeps its place.
      const open = h.relay.openSubs().flatMap((c) => c.subs.map((o) => o.subId.slice(0, 3)));
      expect(open).toEqual(expect.arrayContaining(["ra:", "ls:"]));
      expect(open).not.toContain("po:");
    },
  );

  it("a relay's own words about the question reach nobody, for they may repeat it", async () => {
    h.relay.refuseReq = (id) =>
      id.startsWith("po:") ? `blocked: nobody here may ask for ${B}` : undefined;
    await start();
    const p = await phone("phone", { categories: ["mention", "post"] });
    await name(p, [B]);
    await h.ready();
    await waitFor(
      async () => (await diagnostics(p)).relays[0]?.state.post === "rejected",
      8000,
      "refused",
    );
    const answer = await diagnostics(p);
    expect(answer.readiness).toMatchObject({ public: "ok", post: "none" });
    expect(answer.relays[0]?.message).toBe("the relay refused the question for new posts");
    expect(h.logs.join("\n")).not.toContain(B);
  });

  it("a post that hundreds want does not hold up a reply that comes after it", async () => {
    const n = 300;
    await start();
    const like = await phone("crowd");
    const { store } = h.gateway;
    const row = store.getSubscription(like.id) as SubscriptionRow;
    const rows = Array.from({ length: n }, (_, i) => {
      h.push.status.set(`crowd?${i}`, 201);
      return {
        ...row,
        id: `sub-${i}`,
        pubkey: randomBytes(32).toString("hex"),
        endpoint: `${row.endpoint}?${i}`,
      };
    });
    store.tx(() => {
      for (const r of rows) {
        store.insertSubscription(r);
        store.setAuthors(r.id, { authors: [B, C], replies: false, reposts: false }, unixNow());
      }
    });
    await h.gateway.stop();
    await start();
    await phone("phone", { categories: ["reply"] });
    await reading();
    await waitFor(() => questions(h.relay).length === 1, 8000, "asked for");

    const order: string[] = [];
    const enqueue = store.enqueue;
    h.gateway.store.enqueue = (e) => {
      order.push((JSON.parse(e.payload ?? "{}") as { preview: string }).preview);
      return enqueue.call(h.gateway.store, e);
    };
    const posts = [note(bob, [], "one"), note(carol, [], "two")];
    for (const e of posts) {
      h.relay.publish(e);
    }
    const mine = note(alice, [], "my post");
    h.relay.publish(
      note(
        bob,
        [
          ["e", mine.id, "", "root", A],
          ["p", A],
        ],
        "an answer",
      ),
    );
    await waitFor(() => h.push.for("phone").length === 1, 8000, "the reply");
    await waitFor(() => order.length === 2 * n + 1, 20000, "everybody");
    // Told in turns with the crowd's, not after them.
    expect(order.indexOf("an answer")).toBeLessThan(n);
    // And the crowd's in the order they came.
    expect(order.filter((o) => o !== "an answer")).toEqual([
      ...Array.from({ length: n }, () => "one"),
      ...Array.from({ length: n }, () => "two"),
    ]);
  }, 60000);
});

describe("at relays of the users", () => {
  const world = outsideWorld();
  const { relay, person, diagnostics, at, told } = world;
  const name = (p: Person, authors: string[]) =>
    world.h.bearer(p.token, "PUT", `/subscriptions/${p.id}/authors`, { authors });
  const state = async (p: Person, r: TestRelay) => {
    const o = await at(p, r);
    return [o?.state.post, o?.message];
  };
  const NOT_FOR_POSTS = "new posts are read only where this server is connected for something else";

  it("posts are read where the gateway is connected anyway, and no relay is opened or kept for them", async () => {
    const [shared, alone] = [await relay(), await relay()];
    await world.h.start(on({ posts: true, timing: { outsideLingerSeconds: 1 } }));
    const p = await person([shared, alone], {
      preferences: { categories: ["post"], public_mute_list: false },
    });
    await name(p, [B]);
    await sleep(500);
    expect([shared.connections, alone.connections]).toEqual([0, 0]);
    expect((await diagnostics(p)).readiness).toEqual({ public: "off", dm: "off", post: "none" });
    expect(await state(p, shared)).toEqual(["not-covered", NOT_FOR_POSTS]);

    const other = await person([shared]);
    await waitFor(async () => (await state(p, shared))[0] === "caught-up", 8000, "read along");
    expect((await diagnostics(p)).readiness.post).toBe("degraded");
    const post = note(bob, [], "good morning");
    shared.publish(post);
    await waitFor(() => told(p).includes(post.id), 8000, "a post");
    expect(alone.connections).toBe(0);
    expect(told(other)).toEqual([]);

    // The other one leaves, and with them the reason to be there.
    await world.h.bearer(other.token, "DELETE", `/subscriptions/${other.id}`);
    await waitFor(() => shared.openConnections === 0, 8000, "hung up");
    await waitFor(async () => (await state(p, shared))[0] === "not-covered");
    const meanwhile = note(bob, [], "anybody here?");
    shared.store(meanwhile);
    // Read again for somebody else, it begins anew.
    await sleep(1100);
    await person([shared]);
    await waitFor(async () => (await state(p, shared))[0] === "caught-up", 8000, "read again");
    const next = note(bob, [], "good evening");
    shared.publish(next);
    await waitFor(() => told(p).includes(next.id), 8000, "the next post");
    expect(told(p)).toEqual([post.id, next.id]);
  }, 30000);

  it("somebody with more than posts on has both read at their relays", async () => {
    const r = await relay();
    await world.h.start(on({ posts: true }));
    const p = await person([r], {
      preferences: { categories: ["mention", "post"], public_mute_list: false },
    });
    await name(p, [B]);
    await waitFor(async () => (await diagnostics(p)).readiness.post === "ok", 8000, "both read");
    const events: NostrEvent[] = [note(bob, [], "a post"), note(carol, [["p", p.pk]], "a mention")];
    for (const e of events) {
      r.publish(e);
    }
    await waitFor(() => told(p).length === 2, 8000, "both");
    // Off again: the relay is asked for nobody but its user.
    await world.h.nip98(p.sk, "PATCH", `/subscriptions/${p.id}`, {
      generation: 2,
      preferences: { categories: ["mention"], public_mute_list: false },
    });
    await waitFor(() => questions(r).length === 0, 8000, "nobody is asked for");
    expect((await diagnostics(p)).readiness).toEqual({ public: "ok", dm: "off" });
  });

  it("a relay that complains about the names is not quoted to its other users", async () => {
    const r = await relay();
    await world.h.start(on({ posts: true }));
    const other = await person([r]);
    await world.covered(other, r);
    r.notice(`rate-limited: too many questions for ${B}`);
    await sleep(100);
    r.dropConnections();
    const why = await waitFor(async () => (await at(other, r))?.message, 8000, "left alone");
    expect(why).toBe("rate-limited: too many questions for ...");
    expect(world.h.logs.join("\n")).not.toContain(B);
  });

  it.each<[string, (r: TestRelay) => void]>([
    [
      "with CLOSED",
      (r) => {
        r.refuseReq = (id) =>
          id.startsWith("po:") ? "rate-limited: too many authors in one filter" : undefined;
      },
    ],
    [
      "with a NOTICE",
      (r) => {
        r.holdReqs = (id) => {
          const isForPosts = id.startsWith("po:");
          if (isForPosts) {
            r.notice("rate-limited: too many authors in one filter");
          }
          return isForPosts;
        };
      },
    ],
    [
      "by hanging up",
      (r) => {
        r.holdReqs = (id) => {
          const isForPosts = id.startsWith("po:");
          if (isForPosts) {
            r.dropConnections();
          }
          return isForPosts;
        };
      },
    ],
  ])(
    "a relay that refuses the question for posts (%s) is read for its users as before",
    async (_, refuse) => {
      const r = await relay();
      await world.h.start(on({ posts: true }));
      const p = await person([r], {
        preferences: { categories: ["mention", "post"], public_mute_list: false },
      });
      await world.covered(p, r);
      refuse(r);
      await name(p, [B]);
      await waitFor(() => r.reqs.some((q) => q.subId.startsWith("po:")), 8000, "asked for posts");
      // Nobody else is made to wait for it: neither who comes now, nor after the next lost connection.
      const newcomer = await person([r]);
      await world.covered(newcomer, r);
      r.dropConnections();
      await sleep(100);
      await world.covered(p, r);
      await world.covered(newcomer, r);
      const events = [p, newcomer].map((o) => note(carol, [["p", o.pk]], "hello"));
      for (const e of events) {
        r.publish(e);
      }
      await waitFor(() => told(p).length + told(newcomer).length === 2, 8000, "both told");
      expect((await diagnostics(p)).readiness.post).toBe("none");
      expect(r.reqs.filter((q) => q.subId.startsWith("po:"))).toHaveLength(1);
    },
    20000,
  );

  it("a relay that wants a sign-in first gets none for posts", async () => {
    const r = await relay();
    await world.h.start(on({ posts: true }));
    const p = await person([r], {
      preferences: { categories: ["mention", "post"], public_mute_list: false },
    });
    await world.covered(p, r);
    r.refuseReq = (id) => (id.startsWith("po:") ? "auth-required: members only" : undefined);
    await name(p, [B]);
    await waitFor(async () => (await state(p, r))[0] === "auth-required", 8000, "refused");
    expect((await state(p, r))[1]).toBe(
      "the relay asks for a sign-in, and new posts are read without one",
    );
    expect(r.auths).toBe(0);
    expect((await at(p, r))?.state.public).toBe("caught-up");
  });
});
