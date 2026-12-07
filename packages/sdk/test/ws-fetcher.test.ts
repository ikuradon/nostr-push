/** The built-in WebSocket fetcher, against fake relays (protocol frames). */
import { finalizeEvent, type NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinFetcher, type FetchCandidate, queryVerified } from "../src/index.ts";
import { FakeRelays } from "../src/testing/fake-relays.ts";
import { verifyEvent } from "../src/verify.ts";

const R1 = "wss://relay.one.example/";
const R2 = "wss://relay.two.example/";
const sign = (content: string): NostrEvent =>
  finalizeEvent(
    { kind: 1, created_at: 1_764_719_990, tags: [["p", TEST_PUBKEYS.recipient]], content },
    TEST_SECRET_KEYS.author,
  );
const note = sign("hello");

const collect = async (it: AsyncIterable<FetchCandidate>): Promise<FetchCandidate[]> => {
  const out: FetchCandidate[] = [];
  for await (const c of it) {
    out.push(c);
  }
  return out;
};

const settle = () => new Promise((r) => setTimeout(r, 5));

afterEach(() => {
  vi.useRealTimers();
});

describe("built-in fetcher", () => {
  it("REQ with a random sub id and the filter; events until EOSE; CLOSE sent; socket closed", async () => {
    const net = new FakeRelays().set(R1, { events: [note, sign("other")] });
    const f = builtinFetcher({ webSocket: net.open });
    const filter = { ids: [note.id], limit: 1 };
    const got = await collect(f.query(filter, [R1], { signal: new AbortController().signal }));
    expect(got).toEqual([{ event: note, relay: R1 }]);
    const [req] = net.reqs(R1);
    expect(req?.[0]).toBe("REQ");
    expect(req?.[1]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(req?.[2]).toEqual(filter);
    expect(net.frames("CLOSE")).toEqual([{ relay: R1, frame: ["CLOSE", req?.[1]] }]);
    await settle();
    expect(net.live.size).toBe(0);
    // A second query uses another sub id.
    await collect(f.query(filter, [R1], { signal: new AbortController().signal }));
    expect(net.reqs(R1)[1]?.[1]).not.toBe(req?.[1]);
  });

  it("CLOSED auth-required: the relay is skipped, AUTH is never sent, others still answer", async () => {
    const net = new FakeRelays().set(R1, { authRequired: true }).set(R2, { events: [note] });
    const f = builtinFetcher({ webSocket: net.open });
    const got = await collect(
      f.query({ ids: [note.id] }, [R1, R2], { signal: new AbortController().signal }),
    );
    expect(got).toEqual([{ event: note, relay: R2 }]);
    expect(net.frames("AUTH")).toEqual([]);
    // CLOSED ends that subscription: no CLOSE for it.
    expect(net.frames("CLOSE").map((c) => c.relay)).toEqual([R2]);
    await settle();
    expect(net.live.size).toBe(0);
  });

  it("any CLOSED ends that relay", async () => {
    const net = new FakeRelays().set(R1, { closed: "error: shutting down" });
    const f = builtinFetcher({ webSocket: net.open });
    expect(await collect(f.query({}, [R1], { signal: new AbortController().signal }))).toEqual([]);
  });

  it("timeout: a relay without EOSE gets CLOSE after timeoutMs and its socket is closed", async () => {
    vi.useFakeTimers();
    const net = new FakeRelays().set(R1, { silent: true, events: [note] });
    const f = builtinFetcher({ webSocket: net.open, timeoutMs: 1000 });
    const got: FetchCandidate[] = [];
    const done = (async () => {
      for await (const c of f.query({}, [R1], { signal: new AbortController().signal })) {
        got.push(c);
      }
    })();
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toHaveLength(1);
    expect(net.frames("CLOSE")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(net.frames("CLOSE")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(net.live.size).toBe(0);
  });

  it("ignores malformed, foreign and oversized frames", async () => {
    const big = sign("x".repeat(300 * 1024));
    const net = new FakeRelays().set(R1, {
      frames: [
        "not json",
        "{}",
        '"string"',
        "[]",
        ["EVENT"],
        ["EVENT", "other-sub", note],
        ["EVENT", "$sub"],
        ["EVENT", "$sub", note, "extra"],
        ["NOTICE", "hello"],
        ["OK", note.id, true, ""],
        ["EVENT", "$sub", big],
        ["EOSE", "other-sub"],
      ],
      events: [note],
    });
    const f = builtinFetcher({ webSocket: net.open });
    const got = await collect(f.query({}, [R1], { signal: new AbortController().signal }));
    expect(got).toEqual([{ event: note, relay: R1 }]);
  });

  it("messages for another sub id are ignored: neither their events nor their EOSE", async () => {
    const other = sign("for another subscription");
    const net = new FakeRelays().set(R1, {
      frames: [
        ["EVENT", "other-sub", other],
        ["EOSE", "other-sub"],
        ["CLOSED", "other-sub", "error: nope"],
      ],
      events: [note],
    });
    const f = builtinFetcher({ webSocket: net.open });
    const got = await collect(f.query({}, [R1], { signal: new AbortController().signal }));
    expect(got).toEqual([{ event: note, relay: R1 }]);
  });

  it("binary frames are ignored", async () => {
    const net = new FakeRelays().set(R1, { silent: true });
    const f = builtinFetcher({ webSocket: net.open, timeoutMs: 50 });
    const it = f.query({}, [R1], { signal: new AbortController().signal });
    const p = collect(it);
    await settle();
    const [socket] = [...net.live];
    const [req] = net.reqs(R1);
    const frame = JSON.stringify(["EVENT", req?.[1], note]);
    socket?.receiveRaw(new TextEncoder().encode(frame));
    socket?.receiveRaw(new Blob([frame]));
    socket?.receiveRaw({ toString: () => frame });
    expect(await p).toEqual([]);
  });

  it("at most maxConcurrent sockets at once (default 4); every relay is asked", async () => {
    const net = new FakeRelays();
    const relays = Array.from({ length: 7 }, (_, i) => `wss://r${i}.example/`);
    for (const r of relays) {
      net.set(r, { events: [note] });
    }
    const f = builtinFetcher({ webSocket: net.open });
    const got = await collect(f.query({}, relays, { signal: new AbortController().signal }));
    expect(got.map((g) => g.relay).sort()).toEqual([...relays].sort());
    expect(net.maxOpen).toBeLessThanOrEqual(4);
    expect(new Set(net.opened).size).toBe(7);
    const two = builtinFetcher({ webSocket: net.open, maxConcurrent: 2 });
    net.maxOpen = 0;
    await collect(two.query({}, relays, { signal: new AbortController().signal }));
    expect(net.maxOpen).toBeLessThanOrEqual(2);
  });

  it("abort: CLOSE sent, sockets closed, iteration ends", async () => {
    const net = new FakeRelays().set(R1, { silent: true }).set(R2, { silent: true });
    const f = builtinFetcher({ webSocket: net.open });
    const ctl = new AbortController();
    const p = collect(f.query({}, [R1, R2], { signal: ctl.signal }));
    await settle();
    ctl.abort();
    expect(await p).toEqual([]);
    expect(
      net
        .frames("CLOSE")
        .map((c) => c.relay)
        .sort(),
    ).toEqual([R1, R2]);
    await settle();
    expect(net.live.size).toBe(0);
  });

  it("an already aborted signal opens nothing", async () => {
    const net = new FakeRelays().set(R1, { events: [note] });
    const ctl = new AbortController();
    ctl.abort();
    expect(
      await collect(
        builtinFetcher({ webSocket: net.open }).query({}, [R1], { signal: ctl.signal }),
      ),
    ).toEqual([]);
    expect(net.opened).toEqual([]);
  });

  it("refused connections and a throwing socket factory end that relay", async () => {
    const net = new FakeRelays().set(R1, { refuse: true }).set(R2, { events: [note] });
    const f = builtinFetcher({
      webSocket: (url) => {
        if (url.includes("bad")) {
          throw new SyntaxError("bad url");
        }
        return net.open(url);
      },
    });
    const got = await collect(
      f.query({}, [R1, "wss://bad.example/", R2], { signal: new AbortController().signal }),
    );
    expect(got).toEqual([{ event: note, relay: R2 }]);
  });

  it("takes at most 100 events per relay, then closes it", async () => {
    const events = Array.from({ length: 150 }, (_, i) => ({ id: String(i) }));
    const net = new FakeRelays().set(R1, { events });
    const got = await collect(
      builtinFetcher({ webSocket: net.open }).query({}, [R1], {
        signal: new AbortController().signal,
      }),
    );
    expect(got).toHaveLength(100);
    expect(net.frames("CLOSE")).toHaveLength(1);
  });

  it("with queryVerified: forged candidates are dropped, the genuine one wins and the rest is closed", async () => {
    const net = new FakeRelays()
      .set(R1, { events: [{ ...note, content: "forged" }] })
      .set(R2, { events: [note] });
    const out = await queryVerified(
      builtinFetcher({ webSocket: net.open }),
      { ids: [note.id] },
      [R1, R2],
      {
        verify: verifyEvent,
        timeoutMs: 1000,
        first: true,
      },
    );
    expect(out).toEqual([{ event: note, relay: R2 }]);
    await settle();
    expect(net.live.size).toBe(0);
  });

  it("uses the global WebSocket by default", async () => {
    const net = new FakeRelays().set(R1, { events: [note] });
    vi.stubGlobal("WebSocket", net.WebSocket);
    try {
      const got = await collect(
        builtinFetcher().query({}, [R1], { signal: new AbortController().signal }),
      );
      expect(got).toEqual([{ event: note, relay: R1 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
