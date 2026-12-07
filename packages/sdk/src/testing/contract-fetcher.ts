/**
 * What the SDK relies on in an `EventFetcher` (design §6.1), driven over fake relays keyed by
 * their exact endpoint. The SDK verifies every event itself, so no case asks the fetcher to.
 */
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  randomId,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import type { EventFetcher, FetchCandidate, FetchFilter } from "../relays.ts";
import { type ContractCase, check, equal, until, within } from "./contract.ts";
import { type FakeRelayBehaviour, FakeRelays } from "./fake-relays.ts";

export interface FetcherUnderTest {
  fetcher: EventFetcher;
  /** Runs after the case (close the library, restore globals). */
  dispose?: () => void | Promise<void>;
}

/**
 * Makes the fetcher under test, connected to `relays` and to nothing else: pass `relays.open`
 * (a socket factory) or `relays.WebSocket` (a class) to the library. Give the library no relays
 * of its own. Called anew for every case.
 */
export type MakeFetcher = (
  relays: FakeRelays,
) => EventFetcher | FetcherUnderTest | Promise<EventFetcher | FetcherUnderTest>;

export interface EventFetcherHarness {
  /** Longest a case waits for one step (ms, default 5000). */
  timeoutMs?: number;
  /**
   * `false` leaves out the case where opening a socket throws, for a library that then raises an
   * error outside the query, where no fetcher can catch it. Default `true`.
   */
  throwingSocket?: boolean;
}

const ONE = "wss://one.example.com/";
const TWO = "wss://two.example.com/";
const FOREIGN = "wss://foreign.example.com/";

/** Distinct endpoints on one host: a library that rewrites a URL reaches another of them. */
const ENDPOINTS = [
  "wss://exact.example.com/",
  "wss://exact.example.com/a",
  "wss://exact.example.com/a/",
  "wss://exact.example.com//a",
  "wss://exact.example.com/a?x=1&y=2",
  "wss://exact.example.com/a?y=2&x=1",
  "wss://exact.example.com/a?x=%41",
  "wss://exact.example.com/a?x=A",
  "wss://exact.example.com./",
];

/** How long an aborted query may take to end. */
const PROMPT_MS = 1000;
/** A relay slow enough that an aborted query cannot have ended because of its EOSE. */
const SLOW_MS = 2000;

const normal = (url: string): string => tryNormalizeRelayUrl(url) ?? url;

/** The relays that got a REQ since `from` (an index into `relays.sent`). */
const asked = (relays: FakeRelays, from = 0): string[] => [
  ...new Set(
    relays.sent
      .slice(from)
      .filter((s) => (s.frame as unknown[])[0] === "REQ")
      .map((s) => s.relay),
  ),
];

/**
 * Cases for an `EventFetcher`: it asks only the relays it is given, reports the endpoint it
 * really used, passes on every copy, ends when all relays sent EOSE and when aborted, and a
 * failing relay does not stop the others.
 *
 * ```ts
 * const make = (relays: FakeRelays) => builtinFetcher({ webSocket: relays.open });
 * for (const c of eventFetcherContract(make)) it(c.name, c.run);
 * ```
 */
export const eventFetcherContract = (
  makeFetcher: MakeFetcher,
  harness: EventFetcherHarness = {},
): ContractCase[] => {
  const timeoutMs = harness.timeoutMs ?? 5000;
  const key = generateSecretKey();
  const author = getPublicKey(key);
  /** A new event each time, so no library has it in a cache. */
  const note = (): NostrEvent =>
    finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: randomId(128) },
      key,
    );

  /** Runs `body` with a fresh network and fetcher; whatever it started is aborted afterwards. */
  const using = async (
    behaviours: Record<string, FakeRelayBehaviour>,
    body: (run: {
      relays: FakeRelays;
      query: (
        filter: FetchFilter,
        asked: string[],
        signal?: AbortSignal,
      ) => { got: FetchCandidate[]; ended: Promise<void> };
      abort: AbortController;
    }) => Promise<void>,
  ): Promise<void> => {
    const relays = new FakeRelays();
    for (const [url, behaviour] of Object.entries(behaviours)) {
      relays.set(url, behaviour);
    }
    const made = await makeFetcher(relays);
    const { fetcher, dispose } = "fetcher" in made ? made : { fetcher: made, dispose: undefined };
    const abort = new AbortController();
    try {
      await body({
        relays,
        abort,
        query: (filter, to, signal = abort.signal) => {
          const got: FetchCandidate[] = [];
          const ended = (async () => {
            for await (const c of fetcher.query(filter, to, { signal })) {
              got.push(c);
            }
          })();
          // Observed by the case through `within`; never an unhandled rejection.
          ended.catch(() => undefined);
          return { got, ended };
        },
      });
    } finally {
      abort.abort();
      await dispose?.();
    }
  };

  const from = (got: FetchCandidate[], relay: string, event: NostrEvent): boolean =>
    got.some(
      (c) => normal(c.relay) === relay && (c.event as { sig?: unknown } | null)?.sig === event.sig,
    );

  const tolerates = (what: string, bad: FakeRelayBehaviour): ContractCase => ({
    name: `a relay ${what} does not stop the others`,
    run: async () => {
      const event = note();
      await using(
        { [ONE]: bad, [TWO]: { events: [event], delayMs: 100 } },
        async ({ query, abort }) => {
          const { got, ended } = query({ ids: [event.id] }, [ONE, TWO]);
          let failed: unknown;
          ended.catch((e: unknown) => {
            failed = e ?? "rejected";
          });
          await until(
            () => failed !== undefined || from(got, TWO, event),
            timeoutMs,
            "the other relay's event",
          );
          check(failed === undefined, `the query threw: ${String(failed)}`);
          // It need not end by itself while a relay is failing, but must when aborted.
          abort.abort();
          await within(ended, PROMPT_MS, "the query ends after abort");
        },
      );
    },
  });

  return [
    {
      name: "yields each relay's events with that relay and ends once all sent EOSE",
      run: async () => {
        const [a, b] = [note(), note()];
        await using(
          { [ONE]: { events: [a] }, [TWO]: { events: [b], delayMs: 100 } },
          async ({ query }) => {
            const { got, ended } = query({ ids: [a.id, b.id] }, [ONE, TWO]);
            await within(ended, timeoutMs, "the query ends after EOSE");
            check(from(got, ONE, a), "the first relay's event, reported as from it");
            check(from(got, TWO, b), "the slower relay's event, reported as from it");
            check(
              got.every((c) => [ONE, TWO].includes(normal(c.relay))),
              `a relay that was not asked is reported: ${got.map((c) => c.relay).join(" ")}`,
            );
          },
        );
      },
    },
    {
      name: "ends when the relays have nothing",
      run: async () => {
        await using({ [ONE]: {}, [TWO]: {} }, async ({ query }) => {
          const { got, ended } = query({ ids: [note().id] }, [ONE, TWO]);
          await within(ended, timeoutMs, "the query ends after EOSE");
          equal(got, [], "candidates");
        });
      },
    },
    {
      name: "sends nothing to relays it was not asked for",
      run: async () => {
        const event = note();
        await using(
          { [ONE]: {}, [TWO]: { events: [event] }, [FOREIGN]: { events: [event] } },
          async ({ relays, query }) => {
            const [sent, opened] = [relays.sent.length, relays.opened.length];
            // A tapped event by id, and a relay list by author (NIP-65 lookup).
            for (const filter of [{ ids: [event.id] }, { kinds: [10002], authors: [author] }]) {
              await within(query(filter, [ONE]).ended, timeoutMs, "the query ends");
            }
            equal(asked(relays, sent), [ONE], "relays that got a REQ");
            equal(
              relays.opened.slice(opened).filter((r) => r !== ONE),
              [],
              "other relays connected to",
            );
          },
        );
      },
    },
    {
      name: "reports the endpoint it really used (a URL it would rewrite is skipped)",
      run: async () => {
        const events = ENDPOINTS.map(note);
        const behaviours = Object.fromEntries(
          ENDPOINTS.map((url, i) => [url, { events: [events[i]] }]),
        );
        for (const [i, url] of ENDPOINTS.entries()) {
          await using(behaviours, async ({ relays, query }) => {
            const sent = relays.sent.length;
            const { got, ended } = query({ kinds: [1], authors: [author] }, [url]);
            await within(ended, timeoutMs, `the query of ${url} ends`);
            const endpoint = normal(url);
            check(
              asked(relays, sent).every((r) => r === endpoint),
              `asked ${url}, sent the REQ to ${asked(relays, sent).join(" ")}`,
            );
            for (const c of got) {
              check(
                normal(c.relay) === endpoint && from(got, endpoint, events[i] as NostrEvent),
                `asked ${url}, reported ${c.relay} for ${(c.event as NostrEvent | null)?.id}`,
              );
              equal((c.event as NostrEvent).id, events[i]?.id, `the event served at ${url}`);
            }
            if (i === 0) {
              check(got.length > 0, `nothing from ${url}`);
            }
          });
        }
      },
    },
    {
      name: "passes on every copy: a bad one from one relay does not hide the genuine one",
      run: async () => {
        const event = note();
        const bad = { ...event, sig: "00".repeat(64) };
        await using(
          { [ONE]: { events: [bad] }, [TWO]: { events: [event], delayMs: 100 } },
          async ({ query }) => {
            const { got, ended } = query({ ids: [event.id] }, [ONE, TWO]);
            await within(ended, timeoutMs, "the query ends after EOSE");
            check(from(got, TWO, event), "the genuine copy was not passed on");
          },
        );
      },
    },
    {
      name: "no relays: ends without sending anything",
      run: async () => {
        await using({ [ONE]: {} }, async ({ relays, query }) => {
          const sent = relays.sent.length;
          await within(query({ ids: [note().id] }, []).ended, PROMPT_MS, "the query ends");
          equal(asked(relays, sent), [], "relays that got a REQ");
        });
      },
    },
    {
      name: "an already aborted signal: ends without sending anything",
      run: async () => {
        await using({ [ONE]: {} }, async ({ relays, query }) => {
          const sent = relays.sent.length;
          const { ended } = query({ ids: [note().id] }, [ONE], AbortSignal.abort());
          await within(ended, PROMPT_MS, "the query ends");
          await new Promise((r) => setTimeout(r, 50));
          equal(asked(relays, sent), [], "relays that got a REQ");
        });
      },
    },
    {
      name: "stops on abort: ends at once and closes its subscription",
      run: async () => {
        const event = note();
        await using(
          { [ONE]: { events: [event], delayMs: SLOW_MS } },
          async ({ relays, query, abort }) => {
            const { got, ended } = query({ ids: [event.id] }, [ONE]);
            await until(() => asked(relays).includes(ONE), timeoutMs, "the REQ");
            abort.abort();
            await within(ended, PROMPT_MS, "the query ends after abort");
            equal(got, [], "candidates");
            // CLOSE (some libraries send it once the relay answered) or the socket closed.
            await until(
              () =>
                relays.frames("CLOSE").some((f) => f.relay === ONE) ||
                ![...relays.live].some((s) => s.relay === ONE),
              SLOW_MS + timeoutMs,
              "CLOSE sent or the socket closed",
            );
          },
        );
      },
    },
    tolerates("that refuses the connection", { refuse: true }),
    tolerates("that closes the subscription", { closed: "error: shutting down" }),
    tolerates("that requires AUTH", { authRequired: true }),
    ...(harness.throwingSocket === false
      ? []
      : [tolerates("whose socket cannot be opened (it throws)", { throws: true })]),
  ];
};
