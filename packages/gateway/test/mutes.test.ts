/** Muted words, hashtags and conversations (NIP-51, GUIDE §1.3), end to end. */
import { finalizeEvent, type NostrEvent, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_REFERENCES, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { foldWords } from "../src/mutes.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const ROOT = "1".repeat(64);
const OTHER = "2".repeat(64);

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await h.start({ limits: { max_mute_entries: 20, max_subscriptions_per_pubkey: 50 } });
});
afterAll(async () => {
  await h.close();
});

let n = 0;
let clock = unixNow() - 1000;
const muteList = (tags: string[][]) =>
  finalizeEvent({ kind: 10000, created_at: ++clock, tags, content: "" }, alice);

/** A post of bob's to alice, dated when it is sent. */
interface Post {
  content: string;
  tags: string[][];
  kind: number;
}
const post = (content: string, tags: string[][] = [], kind = 1): Post => ({ content, tags, kind });

/** Which of `posts` ring at a new registration of alice's with these settings. */
const ringing = async (
  posts: Post[],
  settings: { list?: string[][]; mutes?: Record<string, string[]>; publicList?: boolean },
): Promise<Post[]> => {
  const name = `phone-${++n}`;
  const sub = await h.subscribe(alice, await h.push.device(name), {
    preferences: {
      categories: ["dm", "reply", "mention", "repost", "reaction"],
      ...(settings.mutes ? { mutes: settings.mutes } : {}),
      ...(settings.publicList === false ? { public_mute_list: false } : {}),
    },
    ...(settings.list ? { lists: [muteList(settings.list)] } : {}),
  });
  await h.ready();
  // Signed only now: a post dated before the registration's first question is never delivered.
  const events = posts.map((p) =>
    note(bob, [...p.tags, ["nr", String(++clock)], ["p", A]], p.content, unixNow(), p.kind),
  );
  for (const e of events) {
    h.relay.publish(e);
  }
  const { store } = h.gateway;
  await waitFor(() => events.every((e) => store.isSeen(sub.id, e.id)) && store.queueDepth() === 0);
  await h.bearer(sub.token, "DELETE", `/subscriptions/${sub.id}`);
  const rang = h.push.for(name).map((p) => p.id);
  return posts.filter((_, i) => rang.includes((events[i] as NostrEvent).id));
};

describe("mutes of words, hashtags and conversations", () => {
  it("are advertised, and nothing else of the metadata changed", async () => {
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    expect(((await res.json()) as Record<string, unknown>).preferences).toEqual({
      categories: ["dm", "reply", "mention", "repost", "reaction"],
      opt_in_categories: ["quote"],
      from: ["all", "follows"],
      mutes: ["pubkeys", "words", "threads", "hashtags"],
      private_mutes: false,
    });
  });

  const words: [string, string, Post, boolean][] = [
    ["the case does not matter", "casino", post("The best CASINO in town"), false],
    ["nor in the list", "Casino", post("a casino"), false],
    ["the width of the letters does not matter", "ｓａｌｅ", post("Big Sale"), false],
    ["both ways to write a German s", "straße", post("HAUPTSTRASSE 1"), false],
    ["a language without spaces", "ねこ", post("これはねこです"), false],
    ["a phrase over a line break", "buy now", post("Buy\n\nnow"), false],
    ["at the very end", "end", post("this is the end"), false],
    ["an emoji somebody reacted with", "🤡", post("🤡", [["e", OTHER]], 7), false],
    ["a word that is not there", "casino", post("a casin o"), true],
    ["an empty word", "", post("anything"), true],
    ["the letters of a reference", "2", post(`hello ${TEST_REFERENCES.npub}`), true],
    ["next to a reference", "casino", post(`${TEST_REFERENCES.npub}casino`), false],
    ["the JSON of the post somebody reposted", "pubkey", post('{"pubkey":"x"}', [], 6), true],
    ["the letters of a closed message", "iv", post("AAAA?iv=BBBB", [], 4), true],
  ];
  for (const [name, word, sent, rings] of words) {
    it(`word: ${name}`, async () => {
      expect(await ringing([sent], { list: [["word", word]] })).toEqual(rings ? [sent] : []);
    });
  }

  it("word: what a reference is called is not a word of the sender", async () => {
    const { npub, note: id, nevent, naddr } = TEST_REFERENCES;
    const e = post(`yes, as I wrote in ${id} ${nevent} and ${naddr} to ${npub}`);
    const list = ["event", "note", "addr", "pub", "1", "…"].map((w) => ["word", w]);
    expect(await ringing([e], { list })).toEqual([e]);
  });

  it("the last of many words counts, one of more than 100 characters does not", async () => {
    const list = [
      ["word", "x".repeat(101)],
      ...["car", "carpet", "cart", "dog", "a cat", "a"].map((w) => ["word", `${w}!`]),
    ];
    const muted = ["carpet!", "my dog!", "a!", "cart!!"].map((t) => post(t));
    const fine = ["car pet", "x".repeat(300), "a cat", "do g!"].map((t) => post(t));
    expect(await ringing([...muted, ...fine], { list })).toEqual(fine);
  });

  it("hashtag: by the `t` tag, whatever its case", async () => {
    const muted = post("look", [["t", "bitcoin"]]);
    const fine = post("no tag, only #bitcoin in the text");
    expect(await ringing([muted, fine], { list: [["t", "Bitcoin"]] })).toEqual([fine]);
  });

  it("conversation: the root, the post answered, the post reacted to", async () => {
    const muted = [
      post("under the root", [
        ["e", ROOT, "", "root"],
        ["e", OTHER, "", "reply"],
      ]),
      post("an answer to it", [
        ["e", OTHER, "", "root"],
        ["e", ROOT, "", "reply"],
      ]),
      post("without markers", [
        ["e", ROOT],
        ["e", OTHER],
      ]),
      post(
        "a comment",
        [
          ["E", ROOT],
          ["e", OTHER],
        ],
        1111,
      ),
      post("+", [["e", ROOT]], 7),
      post("", [["e", ROOT]], 6),
    ];
    const fine = [
      post("another conversation", [["e", OTHER, "", "root"]]),
      post("only names it", [
        ["e", OTHER, "", "root"],
        ["e", ROOT, "", "mention"],
      ]),
    ];
    expect(await ringing([...muted, ...fine], { list: [["e", ROOT]] })).toEqual(fine);
  });

  it("the registration's own mutes, checked when they are set", async () => {
    const events = [post("casino"), post("x", [["t", "nsfw"]]), post("y", [["e", ROOT]])];
    const mutes = { words: ["Casino"], hashtags: ["NSFW"], threads: [ROOT] };
    expect(await ringing(events, { mutes, publicList: false })).toEqual([]);

    const dev = await h.push.device("refused");
    const create = (m: unknown) =>
      h.nip98(alice, "POST", "/subscriptions", {
        endpoint: dev.endpoint,
        keys: dev.keys,
        vapid_public_key: h.vapid.publicKey,
        preferences: { mutes: m },
      });
    const long = await create({ words: ["x".repeat(101)] });
    expect([long.status, long.body?.error]).toEqual([400, "bad_request"]);
    // One of these characters becomes four when it is compared, and 18 of the other.
    for (const m of [{ words: ["\u2057".repeat(60)] }, { hashtags: ["\ufdfa".repeat(100)] }]) {
      const grown = await create(m);
      expect([grown.status, grown.body?.error]).toEqual([400, "bad_request"]);
    }
    const many = await create({
      words: Array.from({ length: 11 }, (_, i) => `w${i}`),
      threads: Array(10).fill(ROOT),
    });
    expect([many.status, many.body?.error]).toEqual([400, "too_many"]);
  });

  it("a public list the user does not want applied mutes nothing", async () => {
    const e = post("casino");
    expect(await ringing([e], { list: [["word", "casino"]], publicList: false })).toEqual([e]);
  });

  it("of a public list, people count whole, the rest up to max_mute_entries", async () => {
    const list = [
      ...Array.from({ length: 20 }, (_, i) => ["word", `never${i}`]),
      ["word", "casino"],
      ...Array.from({ length: 20 }, (_, i) => ["p", String(i).padStart(64, "0")]),
      ["p", TEST_PUBKEYS.bob],
    ];
    const e = post("casino");
    expect(await ringing([e], { list: list.slice(0, 21) })).toEqual([e]);
    expect(await ringing([post("casino")], { list: list.slice(1, 21) })).toEqual([]);
    expect(await ringing([post("from a muted person")], { list })).toEqual([]);
  });
});

describe("lists and posts made to be slow", () => {
  /** The most CPU time (ms) between two turns of the event loop while `work` runs. */
  const longestStandstill = async (work: () => Promise<unknown>): Promise<number> => {
    // Not the time on the clock, which other programs can take.
    const cpu = () => {
      const { user, system } = process.threadCpuUsage();
      return (user + system) / 1000;
    };
    let longest = 0;
    let last = cpu();
    let done = false;
    const turn = () => {
      const now = cpu();
      longest = Math.max(longest, now - last);
      last = now;
      if (!done) {
        setImmediate(turn);
      }
    };
    setImmediate(turn);
    await work();
    done = true;
    return longest;
  };

  it("the words of one registration have a limit in all", () => {
    const long = (n: number) => foldWords(Array(n).fill("x".repeat(100))).problem;
    expect([long(655), long(656)]).toEqual([undefined, "too_many"]);
  });

  // Each as large as one request may be, with a common beginning that grows when it is compared.
  const words = Array.from({ length: 1600 }, (_, i) => [
    "word",
    "\u2057".repeat(99) + String.fromCodePoint(0x4e00 + i),
  ]);
  const hashtags = Array.from({ length: 1600 }, (_, i) => [
    "t",
    "\ufdfa".repeat(99) + String.fromCodePoint(0x4e00 + i),
  ]);

  it.each([
    ["words", words],
    ["hashtags", hashtags],
  ])(
    "%s: nobody else waits while one post is compared for many registrations",
    async (_, tags) => {
      const slow = await createHarness();
      try {
        await slow.start({ limits: { max_subscriptions_per_pubkey: 50 } });
        const lists = [muteList(tags)];
        const ids: string[] = [];
        for (let i = 0; i < 20; i++) {
          const sub = await slow.subscribe(alice, await slow.push.device(`slow-${i}`), { lists });
          ids.push(sub.id);
        }
        await slow.ready();
        const e = note(bob, [["p", A]], "\u2057".repeat(20_900));
        const { store } = slow.gateway;
        const longest = await longestStandstill(async () => {
          slow.relay.publish(e);
          await waitFor(() => ids.every((id) => store.isSeen(id, e.id)), 30_000);
        });
        expect(longest).toBeLessThan(150);
      } finally {
        await slow.close();
      }
    },
    60_000,
  );
});
