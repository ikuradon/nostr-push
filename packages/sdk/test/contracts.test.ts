/**
 * The published contract suites on the SDK's own implementations, with the real libraries for the
 * adapters, and on broken implementations to show that the cases fail them.
 */
import NDK from "@nostr-dev-kit/ndk";
import {
  type EventFetcherHarness,
  eventFetcherContract,
  type FakeRelays,
  type MakeFetcher,
  recordStoreContract,
} from "@nostr-push/sdk/testing";
import { IndexedDbRecordStore, MemoryRecordStore, type RecordStore } from "@nostr-push/sw/store";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { AbstractSimplePool } from "nostr-tools/abstract-pool";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { createRxNostr, noopVerifier } from "rx-nostr";
import { describe, expect, it, vi } from "vitest";
import { ndkFetcher } from "../src/adapters/ndk.ts";
import { nostrToolsFetcher } from "../src/adapters/nostr-tools.ts";
import { rxNostrFetcher } from "../src/adapters/rx-nostr.ts";
import { builtinFetcher, type EventFetcher } from "../src/index.ts";

(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

describe("recordStoreContract: MemoryRecordStore", () => {
  for (const c of recordStoreContract(() => new MemoryRecordStore())) {
    it(c.name, c.run);
  }
});

describe("recordStoreContract: IndexedDbRecordStore (two connections)", () => {
  const indexedDB = new IDBFactory();
  const names = new WeakMap<RecordStore, string>();
  let n = 0;
  const open = (name: string): RecordStore => {
    const store = new IndexedDbRecordStore({ name, indexedDB });
    names.set(store, name);
    return store;
  };
  for (const c of recordStoreContract(() => open(`contract-${n++}`), {
    otherConnection: (store) => open(names.get(store) as string),
  })) {
    it(c.name, c.run);
  }
});

const failures = async (cases: { name: string; run: () => Promise<void> }[]): Promise<string[]> => {
  const out: string[] = [];
  for (const c of cases) {
    await c.run().catch(() => out.push(c.name));
  }
  return out;
};

describe("recordStoreContract fails broken stores", () => {
  it("an updateValue that reads, waits and writes", async () => {
    class Racy extends MemoryRecordStore {
      override updateValue = async <T>(
        key: string,
        fn: (current: T | undefined) => T | undefined,
      ) => {
        const current = await this.getValue<T>(key);
        await Promise.resolve();
        const next = fn(current);
        if (next !== undefined) {
          await this.setValue(key, next);
        }
        return { written: next !== undefined, value: next ?? current };
      };
    }
    expect(await failures(recordStoreContract(() => new Racy()))).toEqual([
      "updateValue is atomic: concurrent updates are not lost",
      "updateValue: of concurrent claims exactly one writes",
      "takeNotificationTap: of concurrent takes of one tap, exactly one gets it",
    ]);
  });

  it("no updateValue", async () => {
    const without = () => {
      const store: RecordStore = new MemoryRecordStore();
      Object.defineProperty(store, "updateValue", { value: undefined });
      return store;
    };
    expect((await failures(recordStoreContract(without))).length).toBe(5);
  });
});

const libs: { name: string; make: MakeFetcher; harness?: EventFetcherHarness }[] = [
  { name: "built-in", make: (net) => builtinFetcher({ webSocket: net.open }) },
  {
    name: "rx-nostr",
    make: (net) => {
      const rx = createRxNostr({ verifier: noopVerifier, websocketCtor: net.WebSocket as never });
      return { fetcher: rxNostrFetcher(rx), dispose: () => rx.dispose() };
    },
    // rx-nostr 3 raises an uncaught ReferenceError of its own when `new WebSocket` throws.
    harness: { throwingSocket: false },
  },
  {
    name: "NDK",
    make: async (net: FakeRelays) => {
      vi.stubGlobal("WebSocket", net.WebSocket);
      const ndk = new NDK({ enableOutboxModel: false });
      await ndk.connect(10);
      return {
        fetcher: ndkFetcher(ndk),
        dispose: () => {
          // removeRelay, not relay.disconnect(): a pool whose relays all drop reconnects them
          // (through whatever WebSocket is global by then, i.e. the next case's).
          for (const url of [...ndk.pool.relays.keys()]) {
            ndk.pool.removeRelay(url);
          }
          vi.unstubAllGlobals();
        },
      };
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
      return nostrToolsFetcher();
    },
  },
];

describe.each(libs)("eventFetcherContract: $name", ({ make, harness }) => {
  for (const c of eventFetcherContract(make, harness)) {
    it(c.name, c.run, 30_000);
  }
});

describe("eventFetcherContract fails broken fetchers", () => {
  const run = (make: MakeFetcher) => failures(eventFetcherContract(make, { timeoutMs: 1000 }));
  const wrap =
    (change: (inner: EventFetcher) => EventFetcher["query"]): MakeFetcher =>
    (net) => ({ query: change(builtinFetcher({ webSocket: net.open })) });

  it("one that also asks a relay of its own", async () => {
    const failed = await run(
      wrap(
        (inner) => (filter, relays, opts) =>
          inner.query(filter, [...relays, "wss://foreign.example.com/"], opts),
      ),
    );
    expect(failed).toContain("sends nothing to relays it was not asked for");
  });

  it("one that reports the relay it was given instead of the one it used", async () => {
    const failed = await run(
      wrap(
        (inner) =>
          async function* (filter, relays, opts) {
            const rewritten = relays.map((r) => r.replace(/(?<=[^/])\/$/, ""));
            for await (const c of inner.query(filter, rewritten, opts)) {
              yield { ...c, relay: relays[0] as string };
            }
          },
      ),
    );
    expect(failed).toContain(
      "reports the endpoint it really used (a URL it would rewrite is skipped)",
    );
  }, 30_000);

  it("one that ignores the signal", async () => {
    const failed = await run(
      wrap(
        (inner) => (filter, relays) =>
          inner.query(filter, relays, { signal: new AbortController().signal }),
      ),
    );
    expect(failed).toContain("stops on abort: ends at once and closes its subscription");
    expect(failed).toContain("an already aborted signal: ends without sending anything");
  }, 30_000);

  it("one that keeps only the first copy of an id", async () => {
    const failed = await run(
      wrap(
        (inner) =>
          async function* (filter, relays, opts) {
            const seen = new Set<unknown>();
            for await (const c of inner.query(filter, relays, opts)) {
              const id = (c.event as { id?: unknown }).id;
              if (!seen.has(id)) {
                seen.add(id);
                yield c;
              }
            }
          },
      ),
    );
    expect(failed).toEqual([
      "passes on every copy: a bad one from one relay does not hide the genuine one",
    ]);
  }, 30_000);

  it("one that gives up when one socket cannot be opened", async () => {
    const failed = await run((net) => {
      const inner = builtinFetcher({ webSocket: net.open });
      return {
        query: async function* (filter, relays, opts) {
          for (const r of relays) {
            net.open(r).close();
          }
          yield* inner.query(filter, relays, opts);
        },
      };
    });
    expect(failed).toContain(
      "a relay whose socket cannot be opened (it throws) does not stop the others",
    );
  }, 30_000);

  const EARLIER = "reports a relay's event only as that relay's, also after another query got it";
  const CONCURRENT =
    "reports a relay's event only as that relay's, also while another query gets it";

  it("one that answers from its cache as the first asked relay (an earlier query's event)", async () => {
    // Process-wide, like a library's event store.
    const cache = new Map<unknown, unknown>();
    const failed = await run(
      wrap(
        (inner) =>
          async function* (filter, relays, opts) {
            for (const id of filter.ids ?? []) {
              if (cache.has(id) && relays[0]) {
                yield { event: cache.get(id), relay: relays[0] };
              }
            }
            for await (const c of inner.query(filter, relays, opts)) {
              cache.set((c.event as { id?: unknown }).id, c.event);
              yield c;
            }
          },
      ),
    );
    expect(failed).toContain(EARLIER);
  }, 30_000);

  it("one that also reports every event as the first asked relay's", async () => {
    const failed = await run(
      wrap(
        (inner) =>
          async function* (filter, relays, opts) {
            for await (const c of inner.query(filter, relays, opts)) {
              yield c;
              yield { ...c, relay: relays[0] as string };
            }
          },
      ),
    );
    expect(failed).toContain(
      "yields each relay's events with that relay and ends once all sent EOSE",
    );
  }, 30_000);

  it("one whose running queries share what any of them receives", async () => {
    const failed = await run((net) => {
      const inner = builtinFetcher({ webSocket: net.open });
      // The events each running query still has to pass on as its own.
      const running = new Set<{ events: unknown[] }>();
      return {
        query: async function* (filter, relays, opts) {
          const own = { events: [] as unknown[] };
          running.add(own);
          try {
            for await (const c of inner.query(filter, relays, opts)) {
              for (const other of running) {
                if (other !== own) {
                  other.events.push(c.event);
                }
              }
              yield c;
            }
            for (const event of own.events) {
              yield { event, relay: relays[0] as string };
            }
          } finally {
            running.delete(own);
          }
        },
      };
    });
    expect(failed).toContain(CONCURRENT);
    expect(failed).not.toContain(EARLIER);
  }, 30_000);

  it("one that also connects through the global WebSocket, which is restored afterwards", async () => {
    const before = globalThis.WebSocket;
    const failed = await run((net) => {
      const inner = builtinFetcher({ webSocket: net.open });
      return {
        query: async function* (filter, relays, opts) {
          if (relays.length > 0 && !opts.signal.aborted) {
            new WebSocket("wss://foreign.example.com/").close();
          }
          yield* inner.query(filter, relays, opts);
        },
      };
    });
    expect(failed).toContain("sends nothing to relays it was not asked for");
    expect(globalThis.WebSocket).toBe(before);
  }, 30_000);
});
