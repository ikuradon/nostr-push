/** The injectable verifier (design §17): fetch verification, checkTappedEvent, bindSigner. */
import { finalizeEvent, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  bindSigner,
  bindSignerWith,
  checkTappedEvent,
  checkTappedEventWith,
  type EventFetcher,
  type FetchCandidate,
  queryVerified,
  SignerMismatchError,
  type Verifier,
  verifyFetched,
} from "../src/index.ts";
import { verifyEvent } from "../src/verify.ts";

const R1 = "wss://relay.one.example/";
const R2 = "wss://relay.two.example/";
const to = TEST_PUBKEYS.recipient;
const sign = (content: string, tags: string[][] = [["p", to]]): NostrEvent =>
  finalizeEvent({ kind: 1, created_at: 1_764_719_990, tags, content }, TEST_SECRET_KEYS.author);
const note = sign("hello");
const always: Verifier = () => true;

const fetcherOf = (items: FetchCandidate[]): EventFetcher => ({
  query: () =>
    (async function* () {
      yield* items;
    })(),
});

describe("fetch verification with an injected verifier", () => {
  it("calls the verifier once for every candidate that passed the other checks, with a copy", async () => {
    const calls: NostrEvent[] = [];
    const spy: Verifier = (e) => {
      calls.push(e);
      e.content = "mutated by the verifier";
      return verifyEvent(e) || true;
    };
    const other = sign("other");
    const out = await queryVerified(
      fetcherOf([
        { event: note, relay: "wss://foreign.example/" }, // relay not asked
        { event: { ...note, kind: "1" }, relay: R1 }, // shape
        { event: other, relay: R1 }, // filter (ids)
        { event: { ...note, content: "x" }, relay: R1 }, // id recomputed: mismatch
        { event: note, relay: R1 },
        { event: note, relay: R2 }, // duplicate of an accepted id: not checked again
      ]),
      { ids: [note.id] },
      [R1, R2],
      { timeoutMs: 1000, verify: spy },
    );
    expect(out).toEqual([{ event: note, relay: R1 }]);
    expect(calls).toHaveLength(1);
    expect(out[0]?.event.content).toBe("hello");
  });

  it.each<[string, Verifier]>([
    ["false", () => false],
    [
      "a throw",
      () => {
        throw new Error("no");
      },
    ],
    ["a promise of false", async () => false],
    ["a rejection", () => Promise.reject(new Error("no"))],
    ["a truthy non-true value", () => 1 as unknown as boolean],
    ["a promise of a truthy non-true value", async () => "yes" as unknown as boolean],
  ])("rejects on %s", async (_name, verify) => {
    expect(await verifyFetched({ event: note, relay: R1 }, {}, [R1], verify)).toBe(undefined);
  });

  it("accepts a promise of true", async () => {
    expect(await verifyFetched({ event: note, relay: R1 }, {}, [R1], async () => true)).toEqual({
      event: note,
      relay: R1,
    });
  });

  it("an always-true verifier still cannot pass a wrong id, a foreign relay or a duplicate", async () => {
    const forged = { ...note, content: "forged" };
    expect(await verifyFetched({ event: forged, relay: R1 }, {}, [R1], always)).toBe(undefined);
    expect(await verifyFetched({ event: note, relay: R2 }, {}, [R1], always)).toBe(undefined);
    const out = await queryVerified(
      fetcherOf([
        { event: note, relay: R1 },
        { event: note, relay: R1 },
      ]),
      {},
      [R1],
      { timeoutMs: 1000, verify: always },
    );
    expect(out).toHaveLength(1);
  });

  it("a hanging verifier is bounded by the timeout", async () => {
    vi.useFakeTimers();
    try {
      const p = queryVerified(fetcherOf([{ event: note, relay: R1 }]), {}, [R1], {
        timeoutMs: 300,
        verify: () => new Promise<boolean>(() => {}),
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(await p).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("checkTappedEvent with verify", () => {
  const routing = { id: note.id, to, kind: 1, category: "reply" };
  const opts = { fetchedFrom: R1, approvedRelays: [R1] };

  it("without verify: synchronous, unchanged", () => {
    expect(checkTappedEvent(routing, note, opts)).toEqual({ ok: true });
    expect(checkTappedEvent(routing, { ...note, sig: sign("x").sig }, opts)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("with verify: a promise; false, throw or rejection → signature", async () => {
    const p = checkTappedEvent(routing, note, { ...opts, verify: verifyEvent });
    expect(p).toBeInstanceOf(Promise);
    expect(await p).toEqual({ ok: true });
    for (const verify of [() => false, () => Promise.reject(new Error("x"))] as Verifier[]) {
      expect(await checkTappedEvent(routing, note, { ...opts, verify })).toEqual({
        ok: false,
        reason: "signature",
      });
    }
  });

  it("an always-true verifier cannot pass a wrong id, a foreign relay, a wrong recipient, kind or category", async () => {
    const cases: [Parameters<typeof checkTappedEventWith>, string][] = [
      [[routing, { ...note, content: "forged" }, opts, always], "signature"],
      [[{ ...routing, id: sign("other").id }, note, opts, always], "id"],
      [[routing, note, { fetchedFrom: R2, approvedRelays: [R1] }, always], "relay"],
      [[{ ...routing, to: TEST_PUBKEYS.alice }, note, opts, always], "recipient"],
      [[{ ...routing, kind: 7 }, note, opts, always], "kind"],
      [[{ ...routing, category: "zap" }, note, opts, always], "category"],
    ];
    for (const [args, reason] of cases) {
      expect(await checkTappedEventWith(...args)).toEqual({ ok: false, reason });
    }
    expect(await checkTappedEventWith(routing, note, opts, always)).toEqual({ ok: true });
  });

  it("the verifier is not called when the relay or id already fails", async () => {
    const spy = vi.fn(() => true);
    await checkTappedEventWith(routing, note, { fetchedFrom: R2, approvedRelays: [R1] }, spy);
    await checkTappedEventWith({ ...routing, id: sign("o").id }, note, opts, spy);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("bindSigner with verify", () => {
  const signer = {
    getPublicKey: async () => TEST_PUBKEYS.author,
    signEvent: async (t: { kind: number; created_at: number; tags: string[][]; content: string }) =>
      finalizeEvent(t, TEST_SECRET_KEYS.author),
  };
  const template = { kind: 27235, created_at: 1_764_719_990, tags: [], content: "" };

  it("uses the injected verifier for every signed event", async () => {
    const spy = vi.fn(verifyEvent);
    const bound = bindSigner(signer, TEST_PUBKEYS.author, undefined, { verify: spy });
    await bound.signEvent(template);
    expect(spy).toHaveBeenCalledTimes(1);
    const refusing = bindSignerWith(signer, TEST_PUBKEYS.author, undefined, () => false);
    await expect(refusing.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
  });

  it("an always-true verifier cannot pass a wrong id or another pubkey", async () => {
    const tampering = {
      ...signer,
      signEvent: async (t: typeof template) => ({ ...(await signer.signEvent(t)), content: "x" }),
    };
    await expect(
      bindSignerWith(tampering, TEST_PUBKEYS.author, undefined, always).signEvent(template),
    ).rejects.toBeInstanceOf(SignerMismatchError);
    await expect(
      bindSignerWith(signer, TEST_PUBKEYS.alice, undefined, always).signEvent(template),
    ).rejects.toBeInstanceOf(SignerMismatchError);
  });

  it("the default (no verify) is the built-in check", async () => {
    const badSig = {
      ...signer,
      signEvent: async (t: typeof template) => ({
        ...(await signer.signEvent(t)),
        sig: "00".repeat(64),
      }),
    };
    await expect(
      bindSigner(badSig, TEST_PUBKEYS.author).signEvent(template),
    ).rejects.toBeInstanceOf(SignerMismatchError);
    expect(await bindSigner(signer, TEST_PUBKEYS.author).signEvent(template)).toMatchObject({
      pubkey: TEST_PUBKEYS.author,
    });
  });
});

describe("@nostr-push/sdk/verify", () => {
  it("verifyEvent is a Verifier: true for a valid event, false otherwise, never throws", () => {
    expect(verifyEvent(note)).toBe(true);
    expect(verifyEvent({ ...note, sig: sign("x").sig })).toBe(false);
    expect(verifyEvent(null as unknown as NostrEvent)).toBe(false);
  });
});
