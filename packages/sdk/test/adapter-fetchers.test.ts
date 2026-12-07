/**
 * Adapter fetchers on the real libraries (rx-nostr, NDK, nostr-tools) over fake relays. Each
 * library's own verification is switched off where it can be, to show that the SDK's checks
 * alone drop forged and foreign events.
 */
import NDK from "@nostr-dev-kit/ndk";
import { finalizeEvent, type NostrEvent, tryNormalizeRelayUrl } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { AbstractSimplePool } from "nostr-tools/abstract-pool";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { createRxNostr, noopVerifier, type RxNostr } from "rx-nostr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ndkFetcher } from "../src/adapters/ndk.ts";
import { nostrToolsFetcher } from "../src/adapters/nostr-tools.ts";
import { rxNostrFetcher } from "../src/adapters/rx-nostr.ts";
import { type EventFetcher, type FetchCandidate, queryVerified } from "../src/index.ts";
import { FakeRelays } from "../src/testing/fake-relays.ts";
import { verifyEvent } from "../src/verify.ts";

const R1 = "wss://relay.one.example/";
const R2 = "wss://relay.two.example/";
const FOREIGN = "wss://foreign.example/";
const note: NostrEvent = finalizeEvent(
  { kind: 1, created_at: 1_764_719_990, tags: [["p", TEST_PUBKEYS.recipient]], content: "hi" },
  TEST_SECRET_KEYS.author,
);
const forged = { ...note, content: "forged" };

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const collect = async (
  f: EventFetcher,
  relays: string[],
  signal = new AbortController().signal,
): Promise<FetchCandidate[]> => {
  const out: FetchCandidate[] = [];
  for await (const c of f.query({ ids: [note.id] }, relays, { signal })) {
    out.push(c);
  }
  return out;
};

interface Lib {
  name: string;
  /** NDK sends CLOSE only after the relay's EOSE ("relays don't like" an early CLOSE). */
  closeAfterEose?: boolean;
  make: (
    net: FakeRelays,
  ) =>
    | { fetcher: EventFetcher; dispose?: () => void }
    | Promise<{ fetcher: EventFetcher; dispose?: () => void }>;
}

const libs: Lib[] = [
  {
    name: "rx-nostr",
    make: (net) => {
      const rx = createRxNostr({ verifier: noopVerifier, websocketCtor: net.WebSocket as never });
      return { fetcher: rxNostrFetcher(rx), dispose: () => rx.dispose() };
    },
  },
  {
    name: "rx-nostr (lazy getter)",
    make: (net) => {
      let rx: RxNostr | undefined;
      return {
        fetcher: rxNostrFetcher(() => {
          rx ??= createRxNostr({ verifier: noopVerifier, websocketCtor: net.WebSocket as never });
          return rx;
        }),
        dispose: () => rx?.dispose(),
      };
    },
  },
  {
    name: "NDK",
    closeAfterEose: true,
    make: async (net) => {
      vi.stubGlobal("WebSocket", net.WebSocket);
      // NDK connects relays only once its pool is active (the app's ndk.connect()).
      // NDK's own verification stays at its defaults (on): the adapter must cope with it.
      const ndk = new NDK({ enableOutboxModel: false });
      await ndk.connect(10);
      return { fetcher: ndkFetcher(ndk) };
    },
  },
  {
    name: "nostr-tools (given pool)",
    make: (net) => {
      const pool = new AbstractSimplePool({
        verifyEvent: () => true,
        websocketImplementation: net.WebSocket as never,
        maxWaitForConnection: 3000,
      });
      return { fetcher: nostrToolsFetcher(pool), dispose: () => pool.destroy() };
    },
  },
  {
    name: "nostr-tools (own SimplePool)",
    make: (net) => {
      useWebSocketImplementation(net.WebSocket);
      return { fetcher: nostrToolsFetcher() };
    },
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(libs)("$name fetcher", ({ name, make, closeAfterEose }) => {
  it("reports the real source relay and queries only the relays asked", async () => {
    const net = new FakeRelays()
      .set(R1, { events: [] })
      .set(R2, { events: [note] })
      .set(FOREIGN, { events: [note] });
    const { fetcher, dispose } = await make(net);
    try {
      const got = await collect(fetcher, [R1, R2]);
      expect(got.length).toBeGreaterThan(0);
      for (const c of got) {
        expect(c.relay.replace(/\/?$/, "/")).toBe(R2);
      }
      expect(new Set(net.frames("REQ").map((r) => r.relay))).toEqual(new Set([R1, R2]));
      expect(net.opened).not.toContain(FOREIGN);
    } finally {
      dispose?.();
    }
  });

  it("with queryVerified: a forged copy on one relay does not hide the genuine one", async () => {
    const net = new FakeRelays().set(R1, { events: [forged] }).set(R2, { events: [note] });
    const { fetcher, dispose } = await make(net);
    try {
      const out = await queryVerified(fetcher, { ids: [note.id] }, [R1, R2], {
        verify: verifyEvent,
        timeoutMs: 3000,
        first: true,
      });
      expect(out).toEqual([{ event: note, relay: R2 }]);
    } finally {
      dispose?.();
    }
  });

  it("a copy with a bad signature arriving first does not hide the genuine one", async () => {
    // A note no other test uses: a library's global signature cache knows nothing of it.
    const own = finalizeEvent(
      { kind: 1, created_at: 1_764_719_991, tags: [], content: `bad sig first: ${name}` },
      TEST_SECRET_KEYS.author,
    );
    const badSig = { ...own, sig: "00".repeat(64) };
    const net = new FakeRelays()
      .set(R1, { events: [badSig] })
      .set(R2, { events: [own], delayMs: 50 });
    const { fetcher, dispose } = await make(net);
    try {
      const out = await queryVerified(fetcher, { ids: [own.id] }, [R1, R2], {
        verify: verifyEvent,
        timeoutMs: 3000,
        first: true,
      });
      expect(out).toEqual([{ event: own, relay: R2 }]);
    } finally {
      dispose?.();
    }
  });

  it("only forged copies: nothing verified", async () => {
    const net = new FakeRelays().set(R1, { events: [forged] }).set(R2, { events: [forged] });
    const { fetcher, dispose } = await make(net);
    try {
      const out = await queryVerified(fetcher, { ids: [note.id] }, [R1, R2], {
        verify: verifyEvent,
        timeoutMs: 3000,
      });
      expect(out).toEqual([]);
    } finally {
      dispose?.();
    }
  });

  it("abort ends the iteration and closes the subscription (CLOSE sent)", async () => {
    const net = new FakeRelays().set(R1, closeAfterEose ? { delayMs: 300 } : { silent: true });
    const { fetcher, dispose } = await make(net);
    try {
      const ctl = new AbortController();
      const p = collect(fetcher, [R1], ctl.signal);
      for (let i = 0; i < 50 && net.reqs(R1).length === 0; i++) {
        await settle(10);
      }
      expect(net.reqs(R1)).toHaveLength(1);
      ctl.abort();
      expect(await p).toEqual([]);
      for (let i = 0; i < 100 && net.frames("CLOSE").length === 0; i++) {
        await settle(10);
      }
      expect(net.frames("CLOSE").map((c) => c.relay)).toEqual([R1]);
    } finally {
      dispose?.();
    }
  });

  it("no relays: ends at once without connecting", async () => {
    const net = new FakeRelays().set(R1, { events: [note] });
    const { fetcher, dispose } = await make(net);
    try {
      expect(await collect(fetcher, [])).toEqual([]);
      expect(net.opened).toEqual([]);
    } finally {
      dispose?.();
    }
  });
});

describe("rx-nostr fetcher", () => {
  it("a getter that has no instance yet yields nothing", async () => {
    expect(
      await collect(
        rxNostrFetcher(() => undefined),
        [R1],
      ),
    ).toEqual([]);
  });
});

/** Asked URLs each library would send to another endpoint (its own URL form), and kept ones. */
const forms: Record<string, { rewrites: string[]; keeps: string[] }> = {
  // NDK adds a "/" after a path, also after a query.
  NDK: {
    rewrites: ["wss://relay.example/a", "wss://relay.example/a?x=1&y=2"],
    keeps: ["wss://relay.example/a/", "wss://relay.example:443/"],
  },
  // nostr-tools drops a trailing "/" of a path, sorts the query, merges "//".
  "nostr-tools": {
    rewrites: ["wss://relay.example/a/", "wss://relay.example/a?y=2&x=1", "wss://relay.example//a"],
    keeps: ["wss://relay.example/a", "wss://relay.example/a?x=1&y=2", "wss://relay.example/"],
  },
  // rx-nostr drops a trailing "/" of a path, sorts and decodes the query, drops a host's ".".
  "rx-nostr": {
    rewrites: [
      "wss://relay.example/a/",
      "wss://relay.example/a?y=2&x=1",
      "wss://relay.example/a?x=%41",
      "wss://relay.example./",
    ],
    keeps: ["wss://relay.example/a", "wss://relay.example/a?x=1&y=2", "wss://relay.example/"],
  },
};
const formsOf = (name: string) =>
  forms[Object.keys(forms).find((k) => name.startsWith(k)) as string] as {
    rewrites: string[];
    keeps: string[];
  };

describe.each(libs)("gate G1: $name fetcher and the URL form it connects to", ({ name, make }) => {
  // One host serving distinct endpoints, each with a correctly signed event.
  const net = () => {
    const n = new FakeRelays();
    for (const url of [
      "wss://relay.example/",
      "wss://relay.example/a",
      "wss://relay.example/a/",
      "wss://relay.example/a?x=1&y=2",
      "wss://relay.example/a?y=2&x=1",
      "wss://relay.example/a?x=1&y=2/",
      "wss://relay.example/a?x=A",
      "wss://relay.example/a?x=%41",
      "wss://relay.example//a",
      "wss://relay.example./",
    ]) {
      n.set(url, { events: [note] });
    }
    return n;
  };

  it.each(formsOf(name).rewrites)(
    "%s: no socket and no REQ to the rewritten endpoint, nothing accepted",
    async (url) => {
      const n = net();
      const { fetcher, dispose } = await make(n);
      try {
        expect(await collect(fetcher, [url])).toEqual([]);
        const out = await queryVerified(fetcher, { ids: [note.id] }, [url], {
          verify: verifyEvent,
          timeoutMs: 500,
        });
        expect(out).toEqual([]);
        await settle(30);
        expect(n.opened).toEqual([]);
        expect(n.frames("REQ")).toEqual([]);
      } finally {
        dispose?.();
      }
    },
  );

  it.each(formsOf(name).keeps)("%s: asked as is and accepted", async (url) => {
    const n = net();
    const { fetcher, dispose } = await make(n);
    const asked = tryNormalizeRelayUrl(url) as string;
    try {
      const out = await queryVerified(fetcher, { ids: [note.id] }, [url], {
        verify: verifyEvent,
        timeoutMs: 3000,
        first: true,
      });
      expect(out).toEqual([{ event: note, relay: asked }]);
      expect(new Set(n.frames("REQ").map((r) => r.relay))).toEqual(new Set([asked]));
      expect(new Set(n.opened)).toEqual(new Set([asked]));
    } finally {
      dispose?.();
    }
  });
});

describe("NDK fetcher: attribution", () => {
  it("each event is reported with the URL NDK gives (another relay is not approved)", async () => {
    type Opts = {
      onEvent: (e: object, r: { url: string } | undefined) => void;
      onEose: () => void;
    };
    // A stand-in NDK whose subscription reports an event from a relay it was not asked for.
    const fake = {
      outboxTracker: undefined,
      subscribe: (_f: unknown, o: Opts) => ({
        relaySet: { relayUrls: [R1] },
        startPoolMonitor: () => {},
        start: () =>
          queueMicrotask(() => {
            o.onEvent(note, { url: "wss://other.example/" });
            o.onEvent(note, { url: "wss://relay.one.example/" });
            o.onEvent(note, undefined);
            o.onEose();
          }),
        stop: () => {},
      }),
    };
    const got = await collect(ndkFetcher(fake as never), [R1]);
    expect(got.map((c) => c.relay)).toEqual(["wss://other.example/", R1]);
  });
});

describe("gate G2: a library version that cannot target the asked relay sends nothing", () => {
  it("NDK up to 2.13 (relayUrls ignored, no relay set): the subscription is never started", async () => {
    const calls: unknown[][] = [];
    let started = 0;
    let stopped = 0;
    // As NDK <= 2.13: subscribe(filters, opts, relaySet, autoStart), opts.relayUrls ignored.
    const old = {
      outboxTracker: undefined,
      subscribe: (...args: unknown[]) => {
        calls.push(args);
        if (args[3] !== false) {
          started++; // autoStart
        }
        return {
          relaySet: args[2],
          startPoolMonitor: () => {},
          start: () => {
            started++;
          },
          stop: () => {
            stopped++;
          },
        };
      },
    };
    expect(await collect(ndkFetcher(old as never), [R1, R2])).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => [c[2], c[3]])).toEqual([
      [false, false],
      [false, false],
    ]);
    expect(started).toBe(0);
    expect(stopped).toBe(2);
  });

  it("NDK: a relay set with other relays than the asked one is not started", async () => {
    let started = 0;
    const odd = {
      outboxTracker: undefined,
      subscribe: () => ({
        relaySet: { relayUrls: [R1, "wss://app-default.example/"] },
        startPoolMonitor: () => {},
        start: () => {
          started++;
        },
        stop: () => {},
      }),
    };
    expect(await collect(ndkFetcher(odd as never), [R1])).toEqual([]);
    expect(started).toBe(0);
  });

  it("nostr-tools before 2.12 (no subscribeEose): nothing is subscribed", async () => {
    const used: string[] = [];
    const old = new Proxy(
      {},
      {
        get: (_t, key) => {
          used.push(String(key));
          return undefined;
        },
      },
    );
    expect(await collect(nostrToolsFetcher(old as never), [R1])).toEqual([]);
    expect(used).toEqual(["subscribeEose"]);
  });

  it("rx-nostr: the relays go both as on.relays (>= 3.4) and as the older relays option (3.0-3.3)", async () => {
    const options: unknown[] = [];
    const rx = {
      use: (_req: unknown, o: unknown) => {
        options.push(o);
        return {
          subscribe: (h: { complete: () => void }) => {
            queueMicrotask(h.complete);
            return { unsubscribe: () => {} };
          },
        };
      },
    };
    expect(await collect(rxNostrFetcher(rx as never), [R1, "wss://relay.example/a"])).toEqual([]);
    const targets = ["wss://relay.one.example", "wss://relay.example/a"];
    expect(options).toEqual([{ on: { relays: targets }, relays: targets }]);
  });
});

describe("gate G2: an NDK whose internals the fetcher switches off are missing sends nothing", () => {
  // A stand-in NDK whose subscription would deliver the note from the asked relay once started.
  const stand = (withTracker: boolean, withMonitor: boolean) => {
    const log = { subscribed: 0, started: 0, stopped: 0 };
    const ndk = {
      ...(withTracker ? { outboxTracker: undefined } : {}),
      subscribe: (
        _f: unknown,
        o: { onEvent: (e: object, r: { url: string }) => void; onEose: () => void },
      ) => {
        log.subscribed++;
        return {
          relaySet: { relayUrls: [R1] },
          ...(withMonitor ? { startPoolMonitor: () => {} } : {}),
          start: () => {
            log.started++;
            queueMicrotask(() => {
              o.onEvent(note, { url: R1 });
              o.onEose();
            });
          },
          stop: () => {
            log.stopped++;
          },
        };
      },
    };
    return { ndk: ndk as never, log };
  };

  it("control: with both internals the asked relay is queried", async () => {
    const { ndk, log } = stand(true, true);
    expect(await collect(ndkFetcher(ndk), [R1])).toEqual([{ event: note, relay: R1 }]);
    expect(log.started).toBe(1);
  });

  it("no outboxTracker (renamed outbox model): nothing is subscribed", async () => {
    const { ndk, log } = stand(false, true);
    expect(await collect(ndkFetcher(ndk), [R1, R2])).toEqual([]);
    expect(log).toEqual({ subscribed: 0, started: 0, stopped: 0 });
  });

  it("no startPoolMonitor (renamed pool monitor): the subscription is stopped, never started", async () => {
    const { ndk, log } = stand(true, false);
    expect(await collect(ndkFetcher(ndk), [R1])).toEqual([]);
    expect(log).toEqual({ subscribed: 1, started: 0, stopped: 1 });
  });

  it("the real NDK has both internals", () => {
    const ndk = new NDK({ enableOutboxModel: false });
    expect("outboxTracker" in ndk).toBe(true);
    const sub = ndk.subscribe({ ids: [note.id] }, { relayUrls: [R1] }, false, false);
    expect(typeof (sub as unknown as { startPoolMonitor?: unknown }).startPoolMonitor).toBe(
      "function",
    );
    sub.stop();
  });
});

describe("gate nit 2: a subscribe that throws for a later relay stops the earlier ones", () => {
  it("NDK", async () => {
    const stopped: string[] = [];
    const ndk = {
      outboxTracker: undefined,
      subscribe: (_f: unknown, o: { relayUrls: string[] }) => {
        const [url] = o.relayUrls as [string];
        if (url === R2) {
          throw new Error("subscribe failed");
        }
        return {
          relaySet: { relayUrls: [url] },
          startPoolMonitor: () => {},
          start: () => {},
          stop: () => stopped.push(url),
        };
      },
    };
    expect(await collect(ndkFetcher(ndk as never), [R1, R2])).toEqual([]);
    expect(stopped).toEqual([R1]);
  });

  it("NDK: a start that throws stops that subscription and the earlier ones", async () => {
    const stopped: string[] = [];
    const ndk = {
      outboxTracker: undefined,
      subscribe: (_f: unknown, o: { relayUrls: string[] }) => {
        const [url] = o.relayUrls as [string];
        return {
          relaySet: { relayUrls: [url] },
          startPoolMonitor: () => {},
          start: () => {
            if (url === R2) {
              throw new Error("start failed");
            }
          },
          stop: () => stopped.push(url),
        };
      },
    };
    expect(await collect(ndkFetcher(ndk as never), [R1, R2])).toEqual([]);
    expect(stopped).toEqual([R1, R2]);
  });

  it("nostr-tools", async () => {
    const closed: string[] = [];
    const pool = {
      subscribeEose: ([url]: string[]) => {
        if (url === R2) {
          throw new Error("subscribe failed");
        }
        return { close: () => closed.push(url as string) };
      },
    };
    expect(await collect(nostrToolsFetcher(pool as never), [R1, R2])).toEqual([]);
    await settle(0);
    expect(closed).toEqual([R1]);
  });
});

describe("gate G2: NDK's pool monitor", () => {
  it("a relay that connects to the app's pool during the fetch gets no REQ", async () => {
    const LATE = "wss://late.example/";
    const net = new FakeRelays()
      .set(R1, { events: [note], delayMs: 300 })
      .set(LATE, { events: [note] });
    vi.stubGlobal("WebSocket", net.WebSocket);
    const ndk = new NDK({ enableOutboxModel: false });
    await ndk.connect(10);
    const p = collect(ndkFetcher(ndk), [R1]);
    for (let i = 0; i < 100 && net.reqs(R1).length === 0; i++) {
      await settle(5);
    }
    // The app connects another relay while the REQ is open (NDK subscribes open subscriptions
    // to relays that connect later, whatever their relay set).
    ndk.addExplicitRelay(LATE);
    for (let i = 0; i < 100 && !net.opened.includes(LATE); i++) {
      await settle(5);
    }
    await settle(50);
    expect(await p).toEqual([{ event: note, relay: R1 }]);
    expect(net.reqs(LATE)).toEqual([]);
  });
});

describe("gate G2: NDK's outbox model", () => {
  it("an authors filter (kind:10002 lookup) is not sent to NDK's outbox relays", async () => {
    const OUTBOX = ["wss://purplepag.es/", "wss://nos.lol/", "wss://purplerelay.com/"];
    const net = new FakeRelays().set(R1, { events: [] });
    for (const u of OUTBOX) {
      net.set(u, { events: [] });
    }
    vi.stubGlobal("WebSocket", net.WebSocket);
    // Outbox model on (NDK's default), with the app's own outbox relays.
    const ndk = new NDK({ enableOutboxModel: true, outboxRelayUrls: OUTBOX });
    await ndk.connect(10);
    const filter = { kinds: [10002], authors: [TEST_PUBKEYS.recipient] };
    const out: FetchCandidate[] = [];
    for await (const c of ndkFetcher(ndk).query(filter, [R1], {
      signal: new AbortController().signal,
    })) {
      out.push(c);
    }
    await settle(200);
    expect(out).toEqual([]);
    expect(new Set(net.frames("REQ").map((r) => r.relay))).toEqual(new Set([R1]));
    // The app's NDK is left as it was.
    expect(ndk.outboxTracker).toBeDefined();
  });
});
