/** SDK-side verification of fetched events, NIP-65 read relays, NIP-11 back-link, tap targets. */

import { getEventListeners } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { finalizeEvent, KIND, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  confirmAttachedRelays,
  type EventFetcher,
  type FetchCandidate,
  nip11Fetch,
  nip11Url,
  nip65ReadRelays,
  normalizeRelays,
  queryVerified,
  tapTarget,
  verifyFetched,
} from "../src/index.ts";
import { verifyEvent } from "../src/verify.ts";

const R1 = "wss://relay.one.example/";
const R2 = "wss://relay.two.example/";
const sign = (over: Partial<NostrEvent> = {}, sk = TEST_SECRET_KEYS.author): NostrEvent =>
  finalizeEvent(
    {
      kind: over.kind ?? 1,
      created_at: over.created_at ?? 1_764_719_990,
      tags: over.tags ?? [["p", TEST_PUBKEYS.recipient]],
      content: over.content ?? "hello",
    },
    sk,
  );
const note = sign();
const byId = { ids: [note.id] };

/** A fetcher that yields `items` (each after `delayMs`), recording what it was asked. */
const listFetcher = (
  items: FetchCandidate[],
  opts: { delayMs?: number; ignoreAbort?: boolean; throwAt?: number } = {},
) => {
  const calls: { filter: unknown; relays: readonly string[]; signal: AbortSignal }[] = [];
  const fetcher: EventFetcher = {
    query: (filter, relays, { signal }) => {
      calls.push({ filter, relays, signal });
      return (async function* () {
        let i = 0;
        for (const item of items) {
          if (opts.throwAt === i++) {
            throw new Error("boom");
          }
          if (opts.delayMs) {
            await new Promise((r) => setTimeout(r, opts.delayMs));
          }
          if (signal.aborted && !opts.ignoreAbort) {
            return;
          }
          yield item;
        }
        if (opts.ignoreAbort) {
          await new Promise(() => {});
        }
      })();
    },
  };
  return { fetcher, calls };
};

describe("verifyFetched", async () => {
  it("accepts a valid event from an asked relay and returns a normalised relay and a copy", async () => {
    const candidate = { event: structuredClone(note), relay: "WSS://Relay.One.Example:443" };
    const v = await verifyFetched(candidate, byId, [R1], verifyEvent);
    expect(v).toEqual({ event: note, relay: R1 });
    (candidate.event as NostrEvent).content = "changed later";
    (candidate.event as NostrEvent).tags[0]?.push("x");
    expect(v?.event).toEqual(note);
  });

  it("rejects a forged signature", async () => {
    const other = sign({ content: "other" });
    expect(
      await verifyFetched(
        { event: { ...note, sig: other.sig }, relay: R1 },
        byId,
        [R1],
        verifyEvent,
      ),
    ).toBe(undefined);
  });

  it("rejects a wrong id (hash of another event)", async () => {
    const other = sign({ content: "other" });
    const forged = { ...note, id: other.id };
    expect(
      await verifyFetched({ event: forged, relay: R1 }, { ids: [other.id] }, [R1], verifyEvent),
    ).toBe(undefined);
  });

  it("rejects mutated content, tags, kind or created_at", async () => {
    for (const change of [
      { content: "mutated" },
      { tags: [["p", TEST_PUBKEYS.alice]] },
      { kind: 7 },
      { created_at: note.created_at + 1 },
    ]) {
      expect(
        await verifyFetched({ event: { ...note, ...change }, relay: R1 }, byId, [R1], verifyEvent),
      ).toBe(undefined);
    }
  });

  it("rejects a kind:10002 by another pubkey (authors filter)", async () => {
    const list = sign({ kind: KIND.relayList, tags: [["r", R1]] }, TEST_SECRET_KEYS.bob);
    const filter = { kinds: [KIND.relayList], authors: [TEST_PUBKEYS.alice] };
    expect(await verifyFetched({ event: list, relay: R1 }, filter, [R1], verifyEvent)).toBe(
      undefined,
    );
    const own = sign({ kind: KIND.relayList, tags: [["r", R1]] }, TEST_SECRET_KEYS.alice);
    expect(
      (await verifyFetched({ event: own, relay: R1 }, filter, [R1], verifyEvent))?.event,
    ).toEqual(own);
    expect(await verifyFetched({ event: own, relay: R1 }, { kinds: [1] }, [R1], verifyEvent)).toBe(
      undefined,
    );
  });

  it("rejects a relay that was not asked", async () => {
    expect(await verifyFetched({ event: note, relay: R2 }, byId, [R1], verifyEvent)).toBe(
      undefined,
    );
  });

  it("compares relays normalised: equal variants pass, different paths/ports/schemes do not", async () => {
    for (const same of ["wss://relay.one.example", "wss://RELAY.one.example:443/", R1]) {
      expect(
        await verifyFetched(
          { event: note, relay: same },
          byId,
          ["wss://relay.one.example"],
          verifyEvent,
        ),
      ).toEqual({
        event: note,
        relay: R1,
      });
    }
    for (const other of [
      "wss://relay.one.example/inbox",
      "wss://relay.one.example:444/",
      "ws://relay.one.example/",
      "https://relay.one.example/",
      "wss://relay.one.example/?x=1",
    ]) {
      expect(await verifyFetched({ event: note, relay: other }, byId, [R1], verifyEvent)).toBe(
        undefined,
      );
    }
  });

  it("rejects malformed candidates", async () => {
    for (const c of [
      null,
      undefined,
      "x",
      { event: note },
      { event: note, relay: 1 },
      { event: note, relay: "not a url" },
      { event: { ...note, id: note.id.toUpperCase() }, relay: R1 },
      { event: { ...note, tags: [[1]] }, relay: R1 },
      { event: JSON.stringify(note), relay: R1 },
    ]) {
      expect(await verifyFetched(c, {}, [R1], verifyEvent)).toBe(undefined);
    }
  });
});

describe("queryVerified", () => {
  it("removes its abort listener from the caller's signal when it ends", async () => {
    const ctl = new AbortController();
    for (let i = 0; i < 3; i++) {
      const { fetcher } = listFetcher([{ event: note, relay: R1 }]);
      await queryVerified(fetcher, byId, [R1], {
        timeoutMs: 1000,
        verify: verifyEvent,
        signal: ctl.signal,
      });
    }
    expect(getEventListeners(ctl.signal, "abort")).toHaveLength(0);
  });

  it("asks only the normalised, deduplicated relays with a copy of the filter", async () => {
    const { fetcher, calls } = listFetcher([]);
    await queryVerified(fetcher, byId, ["wss://relay.one.example", R1, "bad", R2], {
      verify: verifyEvent,
      timeoutMs: 1000,
    });
    expect(calls[0]?.relays).toEqual([R1, R2]);
    expect(calls[0]?.filter).toEqual(byId);
    expect(calls[0]?.filter).not.toBe(byId);
  });

  it("does not call the fetcher without relays", async () => {
    const { fetcher, calls } = listFetcher([{ event: note, relay: R1 }]);
    expect(
      await queryVerified(fetcher, byId, ["bad"], { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("deduplicates candidates by id (first valid wins)", async () => {
    const { fetcher } = listFetcher([
      { event: note, relay: R1 },
      { event: note, relay: R2 },
      { event: note, relay: R1 },
    ]);
    expect(
      await queryVerified(fetcher, byId, [R1, R2], { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([{ event: note, relay: R1 }]);
  });

  it("a bad candidate before a good one: the good one wins and the search continues", async () => {
    const forged = { ...note, content: "forged" };
    const { fetcher } = listFetcher([
      { event: forged, relay: R1 },
      { event: note, relay: "wss://foreign.example/" },
      { event: note, relay: R2 },
    ]);
    expect(
      await queryVerified(fetcher, byId, [R1, R2], {
        verify: verifyEvent,
        timeoutMs: 1000,
        first: true,
      }),
    ).toEqual([{ event: note, relay: R2 }]);
  });

  it("first: stops at the first valid event and aborts the fetcher", async () => {
    const later = sign({ content: "later" });
    const { fetcher, calls } = listFetcher([
      { event: note, relay: R1 },
      { event: later, relay: R1 },
    ]);
    const out = await queryVerified(fetcher, {}, [R1], {
      verify: verifyEvent,
      timeoutMs: 1000,
      first: true,
    });
    expect(out).toEqual([{ event: note, relay: R1 }]);
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  it("a fetcher that ignores abort and never ends: returns at the timeout", async () => {
    vi.useFakeTimers();
    try {
      const { fetcher, calls } = listFetcher([{ event: note, relay: R1 }], { ignoreAbort: true });
      const p = queryVerified(fetcher, {}, [R1], { verify: verifyEvent, timeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(500);
      expect(await p).toEqual([{ event: note, relay: R1 }]);
      expect(calls[0]?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a fetcher that throws (at once or later) gives what was verified", async () => {
    const throwing: EventFetcher = {
      query: () => {
        throw new Error("no");
      },
    };
    expect(
      await queryVerified(throwing, {}, [R1], { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([]);
    const { fetcher } = listFetcher(
      [
        { event: note, relay: R1 },
        { event: sign({ content: "2" }), relay: R1 },
      ],
      { throwAt: 1 },
    );
    expect(
      await queryVerified(fetcher, {}, [R1], { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([{ event: note, relay: R1 }]);
  });

  it("an endless synchronous fetcher is bounded", async () => {
    const endless: EventFetcher = {
      query: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: { event: { bad: true }, relay: R1 } }),
        }),
      }),
    };
    expect(
      await queryVerified(endless, {}, [R1], { verify: verifyEvent, timeoutMs: 60_000 }),
    ).toEqual([]);
  });

  it("stops when the caller's signal aborts", async () => {
    const ctl = new AbortController();
    const { fetcher } = listFetcher([{ event: note, relay: R1 }], { delayMs: 50 });
    const p = queryVerified(fetcher, {}, [R1], {
      verify: verifyEvent,
      timeoutMs: 10_000,
      signal: ctl.signal,
    });
    ctl.abort();
    expect(await p).toEqual([]);
  });
});

describe("gate G1: relays a browser would reach under another URL", () => {
  // Distinct endpoints under NIP-WP (path and query byte for byte) that WHATWG URL parsing
  // (what `new WebSocket(url)` connects to) turns into another one.
  const rewritten = [
    "wss://relay.example/a/../b",
    "wss://relay.example/./a",
    "wss://relay.example/a/%2e%2E/b",
    "wss://relay.example/a/..",
    "wss://relay.example/.",
    "wss://relay.example/a\\b",
    "wss://relay.example/\u00e4",
    "wss://relay.example/{x}",
    "wss://relay.example/a^b",
    "wss://relay.example/a`b",
    'wss://relay.example/a?x="y"',
    "wss://relay.example/a?y='",
    "wss://relay.example/a?b<c",
  ];
  // Reached as they are (also when another spelling of the same host or port is given).
  const kept = [
    "wss://relay.example/",
    "wss://relay.example",
    "WSS://Relay.Example:443/a",
    "wss://relay.example/a",
    "wss://relay.example/a/",
    "wss://relay.example/a?x=1&y=2",
    "wss://relay.example/a?y=2&x=1",
    "wss://relay.example/%7Ea",
    "wss://relay.example/a;b?c=d|e",
    "wss://relay.example/a?b`c",
    "wss://relay.example/a?",
    "ws://localhost:7777/x",
    "wss://b\u00fccher.example/",
  ];

  it.each(rewritten)("%s is not queried and nothing from it is accepted", async (url) => {
    const { fetcher, calls } = listFetcher([{ event: note, relay: url }]);
    const out = await queryVerified(fetcher, byId, [url, R1], {
      verify: verifyEvent,
      timeoutMs: 1000,
    });
    expect(calls.map((c) => c.relays)).toEqual([[R1]]);
    expect(out).toEqual([]);
    // Alone: the fetcher is not called at all.
    const alone = listFetcher([{ event: note, relay: url }]);
    expect(
      await queryVerified(alone.fetcher, byId, [url], { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([]);
    expect(alone.calls).toEqual([]);
  });

  it.each(kept)("%s is queried and accepted", async (url) => {
    const relay = normalizeRelays([url])[0] as string;
    const { fetcher, calls } = listFetcher([{ event: note, relay: url }]);
    const out = await queryVerified(fetcher, byId, [url], { verify: verifyEvent, timeoutMs: 1000 });
    expect(calls.map((c) => c.relays)).toEqual([[relay]]);
    expect(out).toEqual([{ event: note, relay }]);
  });

  it("distinct endpoints on one host stay distinct", async () => {
    const urls = [
      "wss://relay.example/a",
      "wss://relay.example/a/",
      "wss://relay.example/a?x=1&y=2",
      "wss://relay.example/a?y=2&x=1",
      "wss://relay.example/b",
      "wss://relay.example/a/../b",
    ];
    const { fetcher, calls } = listFetcher([{ event: note, relay: "wss://relay.example/a/../b" }]);
    expect(
      await queryVerified(fetcher, byId, urls, { verify: verifyEvent, timeoutMs: 1000 }),
    ).toEqual([]);
    expect(calls[0]?.relays).toEqual(urls.slice(0, 5));
  });

  it("the NIP-11 document of such a relay is not fetched", async () => {
    const asked: string[] = [];
    const confirmed = await confirmAttachedRelays(
      "https://push.example.com",
      ["wss://relay.example/a/../b", "wss://relay.example/b"],
      async (url) => {
        asked.push(url);
        return { push_gateway: "https://push.example.com" };
      },
    );
    expect(asked).toEqual(["https://relay.example/b"]);
    expect(confirmed).toEqual(["wss://relay.example/b"]);
  });
});

describe("nip65ReadRelays", () => {
  it("takes r tags without a marker or marked read, normalised and deduplicated", () => {
    const list = sign({
      kind: KIND.relayList,
      tags: [
        ["r", "wss://read.example"],
        ["r", "wss://both.example/"],
        ["r", "wss://write.example/", "write"],
        ["r", "wss://READ.example:443/", "read"],
        ["r", "https://not-a-relay.example/"],
        ["r"],
        ["p", "wss://p-tag.example/"],
        ["r", "wss://odd-marker.example/", "inbox"],
      ],
    });
    expect(nip65ReadRelays(list)).toEqual(["wss://read.example/", "wss://both.example/"]);
  });

  it("is empty for another kind", () => {
    expect(nip65ReadRelays({ kind: 3, tags: [["r", R1]] })).toEqual([]);
  });
});

describe("NIP-11 back-link (confirmAttachedRelays)", () => {
  const origin = "https://push.example.com";

  it("confirms only relays whose push_gateway has the gateway's origin", async () => {
    const docs: Record<string, unknown> = {
      "https://relay.one.example/": { push_gateway: "https://push.example.com" },
      "https://relay.two.example/": { push_gateway: "https://push.example.com/some/path" },
      "https://wrong.example/": { push_gateway: "https://push.other.example" },
      "https://missing.example/": { name: "no back-link" },
      "https://scheme.example/": { push_gateway: "http://push.example.com" },
      "https://notastring.example/": { push_gateway: ["https://push.example.com"] },
      "https://bare.example/": { push_gateway: "push.example.com" },
    };
    const asked: string[] = [];
    const fetchNip11 = async (url: string) => {
      asked.push(url);
      if (url === "https://down.example/") {
        throw new Error("offline");
      }
      return docs[url];
    };
    const confirmed = await confirmAttachedRelays(
      origin,
      [
        "wss://relay.one.example",
        "wss://RELAY.two.example:443/",
        "wss://wrong.example/",
        "wss://missing.example/",
        "wss://scheme.example/",
        "wss://notastring.example/",
        "wss://bare.example/",
        "wss://down.example/",
        "not a relay",
        42,
      ],
      fetchNip11,
    );
    expect(confirmed).toEqual(["wss://relay.one.example/", "wss://relay.two.example/"]);
    expect(asked).toHaveLength(8);
  });

  it("nip11Url maps ws(s) to http(s) after normalisation", () => {
    expect(nip11Url("WSS://Relay.Example:443")).toBe("https://relay.example/");
    expect(nip11Url("ws://localhost:7777/x?y")).toBe("http://localhost:7777/x?y");
    expect(nip11Url("https://relay.example/")).toBe(undefined);
  });

  it("nip11Fetch sends Accept: application/nostr+json; a non-2xx is an error", async () => {
    const seen: Headers[] = [];
    const f = nip11Fetch(async (_url, init) => {
      seen.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ push_gateway: origin }), {
        status: seen.length === 1 ? 200 : 404,
      });
    }, 1000);
    expect(await f("https://relay.example/")).toEqual({ push_gateway: origin });
    await expect(f("https://relay.example/")).rejects.toThrow();
    expect(seen[0]?.get("accept")).toBe("application/nostr+json");
  });

  describe("gate G4: only the relay's own, bounded document", () => {
    let server: Server;
    let base = "";
    const pad = (n: number) => JSON.stringify({ push_gateway: origin, pad: "x".repeat(n) });
    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = req.url ?? "";
        if (path === "/moved") {
          res.writeHead(302, { Location: "/doc" });
          res.end();
        } else if (path === "/elsewhere") {
          res.writeHead(307, { Location: `${base}/doc` });
          res.end();
        } else if (path === "/doc") {
          res.writeHead(200, { "Content-Type": "application/nostr+json" });
          res.end(JSON.stringify({ push_gateway: origin }));
        } else if (path === "/big") {
          // Chunked: no Content-Length.
          res.writeHead(200, { "Content-Type": "application/nostr+json" });
          const doc = pad(70 * 1024);
          for (let i = 0; i < doc.length; i += 8192) {
            res.write(doc.slice(i, i + 8192));
          }
          res.end();
        } else if (path === "/just-under") {
          res.writeHead(200, { "Content-Type": "application/nostr+json" });
          res.end(pad(64 * 1024 - pad(0).length));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    const relayAt = (path: string) => `ws://127.0.0.1:${new URL(base).port}${path}`;
    const confirm = (path: string) =>
      confirmAttachedRelays(origin, [relayAt(path)], nip11Fetch(fetch, 2000));

    it("a document that confirms is confirmed (control)", async () => {
      expect(await confirm("/doc")).toEqual([relayAt("/doc")]);
      expect(await confirm("/just-under")).toEqual([relayAt("/just-under")]);
    });

    it("a redirect to a document that would confirm is not confirmed", async () => {
      expect(await confirm("/moved")).toEqual([]);
      expect(await confirm("/elsewhere")).toEqual([]);
    });

    it("a fetch that follows redirects anyway: a redirected response is not confirmed", async () => {
      const following: typeof fetch = (url, init) => fetch(url, { ...init, redirect: "follow" });
      expect(
        await confirmAttachedRelays(origin, [relayAt("/moved")], nip11Fetch(following, 2000)),
      ).toEqual([]);
    });

    it("a body over 64 KiB without Content-Length is not confirmed", async () => {
      expect(await confirm("/big")).toEqual([]);
    });

    it("an oversized body is cancelled, not read to its end", async () => {
      let pulls = 0;
      let cancelled = false;
      const chunk = new TextEncoder().encode(" ".repeat(16 * 1024));
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulls++;
          c.enqueue(chunk);
          if (pulls === 100) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ push_gateway: origin })));
            c.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      const f = nip11Fetch(async () => new Response(body), 2000);
      const outcome = await Promise.race([
        f("https://relay.example/").then(
          () => "confirmed",
          () => "refused",
        ),
        new Promise((r) => setTimeout(() => r("hung"), 1000)),
      ]);
      expect(outcome).toBe("refused");
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThan(10);
    });

    it("nit 6: the body of a non-OK answer is cancelled", async () => {
      let cancelled = false;
      // Never ends by itself: only a cancel releases it.
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      const f = nip11Fetch(async () => new Response(body, { status: 503 }), 2000);
      await expect(f("https://relay.example/")).rejects.toThrow("NIP-11");
      expect(cancelled).toBe(true);
    });

    it.each<[string, number]>([
      ["a non-OK answer", 503],
      ["an oversized body", 200],
    ])("%s whose cancel never settles still fails at once", async (_name, status) => {
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(16 * 1024));
        },
        cancel: () => new Promise<never>(() => {}),
      });
      const f = nip11Fetch(async () => new Response(body, { status }), 2000);
      const outcome = await Promise.race([
        f("https://relay.example/").then(
          () => "confirmed",
          () => "refused",
        ),
        new Promise((r) => setTimeout(() => r("hung"), 500)),
      ]);
      expect(outcome).toBe("refused");
    });

    it("a cancel that rejects is not an unhandled rejection", async () => {
      const body = new ReadableStream<Uint8Array>({
        cancel: () => Promise.reject(new Error("cancel failed")),
      });
      const f = nip11Fetch(async () => new Response(body, { status: 503 }), 2000);
      await expect(f("https://relay.example/")).rejects.toThrow("NIP-11");
    });
  });

  it("normalizeRelays drops invalid entries", () => {
    expect(normalizeRelays([R1, "wss://relay.one.example", null, "ftp://x/", R2])).toEqual([
      R1,
      R2,
    ]);
  });
});

describe("tapTarget", () => {
  const e1 = "a".repeat(64);
  const e2 = "b".repeat(64);
  it("reply and mention: the event itself", () => {
    expect(tapTarget(note, "reply")).toEqual({ id: note.id, relation: "self" });
    expect(tapTarget(note, "mention")).toEqual({ id: note.id, relation: "self" });
  });

  it("reaction, repost, zap: the last valid hex e tag", () => {
    const tags = [
      ["e", e1],
      ["e", e2],
      ["e", "B".repeat(64)],
      ["e", "nothex"],
      ["p", e1],
    ];
    for (const c of ["reaction", "repost", "zap"]) {
      expect(tapTarget({ id: note.id, tags }, c)).toEqual({ id: e2, relation: "referenced" });
    }
    expect(tapTarget({ id: note.id, tags: [["p", e1]] }, "reaction")).toBe(undefined);
  });

  it("anything else: none", () => {
    for (const c of ["dm", "test", undefined, "unknown"]) {
      expect(tapTarget(note, c)).toBe(undefined);
    }
  });
});
