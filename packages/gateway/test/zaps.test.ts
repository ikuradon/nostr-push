/** Zaps (NIP-57, GUIDE §1.3): what rings, what does not, and what the address server is asked. */
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryClass } from "../src/intake.ts";
import { isForAnother, ZapKeys, zapDocumentOf } from "../src/zap-keys.ts";
import { readInvoice } from "../src/zap-receipt.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";
import { asked, listOf, on, outsideWorld } from "./support/outside.ts";
import {
  AddressServer,
  encode,
  invoice,
  profile,
  wordsOf,
  type ZapParts,
  zapReceipt,
} from "./support/zaps.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const B = TEST_PUBKEYS.bob;
const POST = "1".repeat(64);

describe("zaps", () => {
  let h: Harness;
  let server: AddressServer;
  let ahead: number;
  const now = () => unixNow() + ahead;

  beforeEach(async () => {
    ahead = 0;
    h = await createHarness();
    server = new AddressServer();
    await server.start();
  });
  afterEach(async () => {
    await h.close();
    await server.stop();
  });

  let n = 0;
  /** A phone of alice's, who gets her zaps at the server. */
  const phone = async (preferences?: Record<string, unknown>, lists: NostrEvent[] = []) => {
    const name = `phone-${++n}`;
    const sub = await h.subscribe(alice, await h.push.device(name), {
      ...(preferences ? { preferences } : {}),
      lists: [profile(alice, { lud06: server.lud06("alice") }), ...lists],
    });
    const rang = () => h.push.for(name);
    // Pushes are sent side by side, and may arrive in another order.
    return { ...sub, rang, pushOf: ({ id }: NostrEvent) => rang().find((p) => p.id === id) };
  };
  const zap = (over: Partial<ZapParts> = {}) =>
    zapReceipt({ from: bob, to: A, server: server.sk, ...over });
  const publish = async (sub: { id: string }, ...events: NostrEvent[]) => {
    for (const e of events) {
      h.relay.publish(e);
    }
    const { store } = h.gateway;
    await waitFor(
      () => events.every((e) => store.isSeen(sub.id, e.id)) && store.queueDepth() === 0,
    );
  };
  const outcome = (name: string) =>
    h.gateway.metrics.get("nostr_push_events_evaluated_total", { outcome: name });
  const missing = async (sub: { id: string; token: string }) =>
    (await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`)).body?.missing_lists;
  const kinds = () =>
    new Set(
      h.relay
        .openSubs()
        .flatMap((c) => c.subs)
        .flatMap((s) => s.filters)
        .flatMap((f) => f.kinds ?? []),
    );

  it("ring with the sum, who paid and what they wrote", async () => {
    await h.start({ zaps: true });
    const sub = await phone({ categories: ["zap"] });
    expect(await missing(sub)).toEqual([10000]);
    await h.ready();
    // Read ahead, before anybody pays.
    h.gateway.maintenance();
    await waitFor(() => server.asked.length === 1);

    const first = zap({ content: "Great\npost!", amount: "2100500p", tags: [["e", POST]] });
    const second = zap({ amount: "1m" });
    await publish(sub, first, second);
    expect(sub.pushOf(first)).toEqual({
      v: 1,
      to: A,
      sub: sub.id,
      id: first.id,
      relay: h.relay.url,
      kind: 9735,
      category: "zap",
      created_at: first.created_at,
      from: B,
      preview: "Great post!",
      // Millisats are rounded down.
      amount: 210,
    });
    expect(sub.pushOf(second)).toMatchObject({ from: B, amount: 100_000 });
    expect(sub.pushOf(second)).not.toHaveProperty("preview");
    expect(deliveryClass("zap")).toEqual({ ttl: 86400, urgency: "normal" });
    expect(h.push.deliveries[0]?.headers).toMatchObject({ urgency: "normal" });
    expect(server.asked).toEqual(["/.well-known/lnurlp/alice"]);
  });

  it("change nothing for whoever has not named them, and are the operator's to offer", async () => {
    const metadata = async () =>
      (await (await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`)).json())
        .preferences as Record<string, string[]>;
    await h.start();
    expect((await metadata()).opt_in_categories).toEqual(["quote"]);
    const before = await phone();

    // The same database under a gateway that offers them.
    await h.restart({ zaps: true });
    await h.ready();
    expect((await metadata()).opt_in_categories).toEqual(["zap", "quote"]);
    expect((await metadata()).categories).not.toContain("zap");
    expect(kinds()).not.toContain(9735);
    expect(kinds()).not.toContain(0);
    const both = await phone({ categories: ["reply", "zap"] });
    await h.ready();
    expect(kinds()).toContain(9735);
    await waitFor(() => kinds().has(0));
    const paid = zap();
    await publish(both, paid);
    expect(both.rang().map((p) => p.id)).toEqual([paid.id]);
    expect(before.rang()).toEqual([]);

    // And turned off again: it stays in the settings, and nobody is asked for anything.
    await h.restart({ zaps: false });
    await h.ready();
    h.gateway.maintenance();
    const { body } = await h.nip98(alice, "GET", `/subscriptions/${both.id}`);
    expect(body?.preferences).toMatchObject({ categories: ["reply", "zap"] });
    expect(kinds()).not.toContain(9735);
    expect(kinds()).not.toContain(0);
    expect(server.asked).toHaveLength(1);
  });

  it("do not ring where the receipt does not hold", async () => {
    await h.start({ zaps: true });
    const sub = await phone({ categories: ["zap"] });
    await h.ready();
    /** The server's receipt with one tag more than its request has. */
    const alsoTagged = (receipt: NostrEvent, tag: string[]) =>
      finalizeEvent({ ...receipt, tags: [...receipt.tags, tag] }, server.sk);
    const other = JSON.stringify(finalizeEvent({ ...zap(), kind: 9734 }, carol));
    const wrong: [string, NostrEvent][] = [
      ["signed by somebody else than her server", zap({ server: carol })],
      ["no request", zap({ receipt: { description: "hello" } })],
      ["an invoice for another request", zap({ receipt: { description: other } })],
      ["no invoice", zap({ receipt: { bolt11: "lnbc210n1pretend" } })],
      ["an invoice without an amount", zap({ amount: "" })],
      ["another sum than was asked for", zap({ tags: [["amount", "2100000"]] })],
      ["a request for two people", zap({ tags: [["p", B]] })],
      ["a request for somebody else", alsoTagged(zap({ to: B }), ["p", A])],
      // Her server signs for all who have an address there.
      ["paid to another address at her server", zap({ tags: [["lnurl", server.lud06("bob")]] })],
      [
        "a receipt for another post",
        alsoTagged(zap({ tags: [["e", POST]] }), ["e", "2".repeat(64)]),
      ],
    ];
    const unsigned = JSON.parse(
      zap().tags.find(([name]) => name === "description")?.[1] as string,
    ) as NostrEvent;
    const forged = JSON.stringify({ ...unsigned, content: "I paid", pubkey: B });
    wrong.push([
      "a request nobody signed",
      zap({ receipt: { description: forged, bolt11: invoice("210n", forged) } }),
    ]);
    for (const [why, receipt] of wrong) {
      await publish(sub, receipt);
      expect(sub.rang(), why).toEqual([]);
    }
    expect(outcome("zap-invalid")).toBe(wrong.length);
    const right = [
      [["amount", "21000"]],
      [["lnurl", server.lud06("alice")]],
      [["lnurl", server.lud06("Alice").toUpperCase()]],
      // What nobody can read says nothing.
      [["lnurl", "alice"]],
    ];
    await publish(sub, zap(), ...right.map((tags) => zap({ tags })));
    expect(sub.rang()).toHaveLength(5);
    // One question for all of them: none of the forged ones brought another.
    expect(server.asked).toHaveLength(1);
  });

  it("are from who paid: filters and mutes look at them, and nobody is told of their own", async () => {
    await h.start({ zaps: true });
    const sub = await phone({ categories: ["zap"], from: { zap: "follows" } }, [
      finalizeEvent(
        {
          kind: 3,
          created_at: unixNow(),
          content: "",
          tags: [
            ["p", B],
            ["p", A],
          ],
        },
        alice,
      ),
      finalizeEvent(
        {
          kind: 10000,
          created_at: unixNow(),
          content: "",
          tags: [
            ["word", "casino"],
            ["e", POST],
          ],
        },
        alice,
      ),
    ]);
    await h.ready();
    const fine = zap({ content: "for the coffee" });
    await publish(
      sub,
      zap({ from: carol }),
      zap({ content: "Come to my CASINO" }),
      zap({ tags: [["e", POST]] }),
      zap({ from: alice }),
      fine,
    );
    expect(sub.rang().map((p) => p.id)).toEqual([fine.id]);
  });

  it("without a name, and out of the public's sight", async () => {
    await h.start({ zaps: true });
    const sub = await phone({ categories: ["zap"] });
    await h.ready();
    const nameless = zap({ from: generateSecretKey(), content: "guess", tags: [["anon", ""]] });
    const { tags, ...rest } = zap({ content: "psst" });
    const hidden = finalizeEvent({ ...rest, tags: [...tags, ["-"]] }, server.sk);
    await publish(sub, nameless, hidden);
    expect(sub.pushOf(nameless)).toMatchObject({ preview: "guess", amount: 21 });
    expect(sub.pushOf(nameless)).not.toHaveProperty("from");
    expect(sub.pushOf(hidden)).toMatchObject({ category: "zap" });
    for (const name of ["from", "preview", "amount"]) {
      expect(sub.pushOf(hidden)).not.toHaveProperty(name);
    }
  });

  it("ring once for each payment, whatever id its receipt has", async () => {
    await h.start({ zaps: true });
    const sub = await phone({ categories: ["zap"] });
    await h.ready();
    const receipt = zap();
    const again = finalizeEvent({ ...receipt, created_at: receipt.created_at + 1 }, server.sk);
    await publish(sub, receipt, again);
    // Also after a restart.
    await h.restart({ zaps: true });
    await h.ready();
    const third = finalizeEvent({ ...receipt, created_at: receipt.created_at + 2 }, server.sk);
    await publish(sub, third);
    expect(sub.rang().map((p) => p.id)).toEqual([receipt.id]);
  });

  it("are checked at the address in the newest profile, also one that a relay brings", async () => {
    const next = new AddressServer();
    await next.start();
    try {
      await h.start({ zaps: true });
      const sub = await phone({ categories: ["zap"] });
      await h.ready();
      const newest = profile(alice, { lud06: next.lud06("alice") }, unixNow() + 1);
      h.relay.publish(newest);
      await waitFor(() => h.gateway.store.getList(sub.id, 0)?.id === newest.id);
      const paid = zap({ server: next.sk });
      await publish(sub, zap(), paid);
      expect(sub.rang().map((p) => p.id)).toEqual([paid.id]);
      expect([server.asked.length, next.asked.length]).toEqual([0, 1]);
    } finally {
      await next.stop();
    }
  });

  it("are dropped and counted where nobody can say who signs them", async () => {
    await h.start({ zaps: true }, { now });
    server.silent = true;
    const sub = await phone({ categories: ["zap", "mention"] });
    const poor = await h.subscribe(carol, await h.push.device("poor"), {
      preferences: { categories: ["zap"], public_mute_list: false },
    });
    expect(await missing(poor)).toEqual([0]);
    await h.ready();
    const began = performance.now();
    await publish(sub, zap());
    expect(performance.now() - began).toBeGreaterThan(2900);
    // The server is left alone now, and what comes next does not wait.
    const next = performance.now();
    const mention = note(bob, [["p", A]]);
    await publish(sub, zap(), mention);
    expect(performance.now() - next).toBeLessThan(2000);
    expect(sub.rang().map((p) => p.id)).toEqual([mention.id]);
    expect(outcome("zap-unchecked")).toBe(2);
    expect(server.asked).toHaveLength(1);

    // It answers again.
    server.silent = false;
    ahead = 301;
    const paid = zap({ at: now() });
    await publish(sub, paid);
    expect(sub.rang().map((p) => p.id)).toEqual([mention.id, paid.id]);

    // Without a lightning address there is nobody to ask.
    const receipt = zapReceipt({
      from: bob,
      to: getPublicKey(carol),
      server: server.sk,
      at: now(),
    });
    await publish(poor, receipt);
    expect(h.push.for("poor")).toEqual([]);
    expect(outcome("zap-unchecked")).toBe(3);
  }, 15000);
});

describe("zaps at outside relays", () => {
  const w = outsideWorld();

  it("are asked for only for whoever wants them, and need the profile", async () => {
    await w.h.start(on({ zaps: true }));
    const r = await w.relay();
    const kindsFor = (pk: string) =>
      r
        .openSubs()
        .flatMap((c) => c.subs)
        .flatMap((s) => s.filters)
        .filter((f) => (f["#p"] as string[] | undefined)?.includes(pk))
        .map((f) => f.kinds);
    const plain = await w.person([r]);
    const sk = generateSecretKey();
    const paid = await w.h.subscribe(sk, await w.h.push.device("paid"), {
      preferences: { categories: ["zap"], public_mute_list: false },
      relays: { nip65_read: true },
      lists: [listOf(sk, [r])],
    });
    const pk = getPublicKey(sk);
    await waitFor(() => asked(r).includes(plain.pk) && asked(r).includes(pk));
    expect(kindsFor(plain.pk)).toEqual([[1, 1111, 30023]]);
    expect(kindsFor(pk)).toEqual([[1, 6, 7, 16, 1111, 9735, 30023]]);
    const diagnostics = async () =>
      (await w.h.bearer(paid.token, "GET", `/subscriptions/${paid.id}/relays`)).body;
    await waitFor(async () => {
      const d = (await diagnostics()) as { relays: { state: { public?: string } }[] };
      return d.relays[0]?.state.public === "caught-up";
    });
    expect(await diagnostics()).toMatchObject({
      readiness: { public: "degraded" },
      missing_lists: [0],
    });
    await w.h.bearer(paid.token, "POST", `/subscriptions/${paid.id}/lists`, {
      lists: [profile(sk, {})],
    });
    expect(await diagnostics()).toMatchObject({ readiness: { public: "ok" }, missing_lists: [] });
  });
});

describe("the document of a lightning address", () => {
  const strict = { allowInsecure: false };
  const at = (content: Record<string, unknown>) => zapDocumentOf(profile(alice, content), strict);
  const lnurl = (url: string) => encode("lnurl", wordsOf(Buffer.from(url)));

  it("lies where the profile says, at public addresses only", () => {
    const url = "https://pay.example.com/.well-known/lnurlp/alice";
    expect(at({ lud16: " Alice@Pay.example.com " })).toBe(url);
    expect(at({ lud06: lnurl("https://pay.example.com/u?id=1") })).toBe(
      "https://pay.example.com/u?id=1",
    );
    // An old one often stays behind the one that is shown.
    expect(at({ lud16: "alice@pay.example.com", lud06: lnurl("https://old.example.com/") })).toBe(
      url,
    );
    for (const content of [
      {},
      { lud16: "alice" },
      { lud16: "alice@pay.example.com/x?" },
      { lud16: "alice@127.0.0.1" },
      { lud16: "alice@192.168.1.1" },
      { lud16: 21 },
      { lud06: "lnurl1broken" },
      { lud06: lnurl("http://pay.example.com/") },
      { lud06: lnurl("https://[::1]/") },
      { lud06: lnurl("https://pay.example.com:8443/") },
    ]) {
      expect(at(content), JSON.stringify(content)).toBeUndefined();
    }
    expect(zapDocumentOf(undefined, strict)).toBeUndefined();
    expect(zapDocumentOf(note(alice, [], "no JSON", 1, 0), strict)).toBeUndefined();
  });

  it("is the user's by any address in their profile, and another's by any other", () => {
    const old = lnurl("https://pay.example.com/links/1");
    const both = profile(alice, { lud16: "alice@pay.example.com", lud06: old });
    const named = (name: string) => lnurl(`https://pay.example.com/.well-known/lnurlp/${name}`);
    for (const own of [named("alice"), old, "Alice@pay.example.com", undefined, "", "lnurl1x"]) {
      expect(isForAnother(both, own), own).toBe(false);
    }
    for (const other of [named("bob"), "bob@pay.example.com", lnurl("https://pay.example.com/")]) {
      expect(isForAnother(both, other), other).toBe(true);
    }
  });

  it("is read ahead, a few at a time, and asked for again only now and then", async () => {
    let now = 1_000_000;
    let key: string | null = "a".repeat(64);
    const questions: string[] = [];
    const answers: string[] = [];
    const keys = new ZapKeys({
      fetch: async (url) => {
        questions.push(url);
        if (key === null) {
          throw new Error("away");
        }
        return key;
      },
      now: () => now,
      onAnswer: (result) => answers.push(result),
    });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    const urls = new Set(Array.from({ length: 25 }, (_, i) => `https://pay.example.com/${i}`));
    keys.readAhead(urls);
    await settled();
    expect(questions).toHaveLength(20);
    keys.readAhead(urls);
    await settled();
    keys.readAhead(urls);
    expect(new Set(questions)).toEqual(urls);
    expect(questions).toHaveLength(25);

    const [url = ""] = urls;
    const [old, fresh] = [key, "b".repeat(64)] as const;
    expect(await keys.signs(url, old, "bob")).toBe(true);
    expect(questions).toHaveLength(25);
    // The server has a new key, and somebody tries one of their own: one question in five minutes.
    key = fresh;
    expect(await keys.signs(url, fresh, "bob")).toBe(false);
    now += 300;
    expect(await keys.signs(url, fresh, "bob")).toBe(true);
    expect(await keys.signs(url, "c".repeat(64), "bob")).toBe(false);
    expect(questions).toHaveLength(26);

    // Away: the copy counts until its day is over, and the server is tried once an hour.
    key = null;
    now += 23 * 3600;
    const only = new Set([url]);
    keys.readAhead(only);
    keys.readAhead(only);
    await settled();
    expect(questions).toHaveLength(27);
    expect(await keys.signs(url, fresh, "bob")).toBe(true);
    now += 3600;
    expect(await keys.signs(url, fresh, "bob")).toBeUndefined();
    expect(answers.filter((a) => a === "failed")).toHaveLength(2);
  });

  it("is not asked for without end by somebody who changes their address all the time", async () => {
    let questions = 0;
    const keys = new ZapKeys({
      fetch: async () => {
        questions++;
        return "a".repeat(64);
      },
      now: unixNow,
      onAnswer: () => {},
    });
    for (let i = 0; i < 50; i++) {
      await keys.signs(`https://pay.example.com/${i}`, "a".repeat(64), "mallory");
    }
    expect(questions).toBe(5);
    expect(await keys.signs("https://pay.example.com/bob", "a".repeat(64), "bob")).toBe(true);
  });
});

describe("an invoice", () => {
  it("is read as BOLT 11 writes it", () => {
    // The example with a description hash there: 20 mBTC.
    expect(
      readInvoice(
        "lnbc20m1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqscc6gd6ql3jrc5yzme8v4ntcewwz5cnw92tz0pc8qcuufvq7khhr8wpald05e92xw006sq94mg8v2ndf4sefvf9sygkshp5zfem29trqq2yxxz7",
      ),
    ).toEqual({
      msats: 2_000_000_000,
      paymentHash: "0001020304050607080900010203040506070809000102030405060708090102",
      descriptionHash: "3925b6f67e2c340036ed12093dd44e0368df1b6ea26c53dbe4811f58fd5db8c1",
    });
    for (const [amount, msats] of [
      ["1", 100_000_000_000],
      ["25u", 2_500_000],
      ["1n", 100],
      ["10p", 1],
      // Less than anybody can pay, or more than there is.
      ["15p", undefined],
      ["0n", undefined],
      ["99999999999", undefined],
      ["", undefined],
    ] as const) {
      expect(readInvoice(invoice(amount, "for a zap"))?.msats, amount).toBe(msats);
    }
    const broken = invoice("210n", "for a zap").replace(/.$/, (c) => (c === "q" ? "p" : "q"));
    expect(readInvoice(broken)).toBeUndefined();
  });
});
