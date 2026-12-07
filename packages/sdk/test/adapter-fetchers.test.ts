/**
 * Adapter fetchers on the real libraries (rx-nostr, NDK, nostr-tools) over fake relays. Each
 * library's own verification is switched off where it can be, to show that the SDK's checks
 * alone drop forged and foreign events.
 */
import NDK from "@nostr-dev-kit/ndk";
import { finalizeEvent, type NostrEvent } from "@nostr-push/protocol";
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

describe("NDK fetcher: relay URLs NDK rewrites", () => {
  it("an approved relay with a path (NDK adds '/') is reported as asked and accepted", async () => {
    const PATH = "wss://relay.example/nostr";
    // A server that answers on both spellings, as most do.
    const net = new FakeRelays().set(PATH, { events: [note] }).set(`${PATH}/`, { events: [note] });
    vi.stubGlobal("WebSocket", net.WebSocket);
    const ndk = new NDK({ enableOutboxModel: false });
    await ndk.connect(10);
    expect(await collect(ndkFetcher(ndk), [PATH])).toEqual([{ event: note, relay: PATH }]);
    expect(net.opened).toEqual([`${PATH}/`]);
    const out = await queryVerified(ndkFetcher(ndk), { ids: [note.id] }, [PATH], {
      verify: verifyEvent,
      timeoutMs: 3000,
      first: true,
    });
    expect(out.map((v) => v.relay)).toEqual([PATH]);
  });
});

describe("NDK fetcher: attribution", () => {
  it("an event from another relay than the subscription's keeps NDK's name (not approved)", async () => {
    type Opts = {
      onEvent: (e: object, r: { url: string } | undefined) => void;
      onEose: () => void;
    };
    // A stand-in NDK whose subscription reports an event from a relay it was not asked for.
    const fake = {
      subscribe: (_f: unknown, o: Opts) => {
        queueMicrotask(() => {
          o.onEvent(note, { url: "wss://other.example/" });
          o.onEvent(note, { url: "wss://relay.one.example/" });
          o.onEvent(note, undefined);
          o.onEose();
        });
        return { stop: () => {} };
      },
    };
    const got = await collect(ndkFetcher(fake as never), [R1]);
    expect(got.map((c) => c.relay)).toEqual(["wss://other.example/", R1]);
  });
});
