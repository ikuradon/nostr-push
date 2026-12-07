/**
 * Relay reads for tap verification (design §6): the `EventFetcher` contract, the SDK-side
 * verification every candidate goes through whatever the fetcher, NIP-65 read relays and the
 * NIP-11 back-link check of attached relays (NIP-WP "Discovery").
 */
import { isEventShape, KIND, type NostrEvent, tryNormalizeRelayUrl } from "@nostr-push/protocol";
import { checkEvent, copyEvent, type Verifier } from "./verifier.ts";

/** The only filter fields the SDK sends. */
export interface FetchFilter {
  ids?: string[];
  kinds?: number[];
  authors?: string[];
  limit?: number;
}

/** One candidate as a fetcher reports it: unverified, with the relay it really came from. */
export interface FetchCandidate {
  event: unknown;
  relay: string;
}

/**
 * Fetches candidates from relays. It MUST query only `relays` and report the real source
 * relay of each event; it SHOULD stop when `signal` aborts. Its own verification is never
 * trusted: the SDK checks every candidate (`verifyFetched`).
 */
export interface EventFetcher {
  query(
    filter: FetchFilter,
    relays: readonly string[],
    opts: { signal: AbortSignal },
  ): AsyncIterable<FetchCandidate>;
}

/** A candidate that passed `verifyFetched`: a copy of the event and the normalised relay. */
export interface FetchedEvent {
  event: NostrEvent;
  relay: string;
}

/** Normalised, deduplicated relay URLs; invalid ones are dropped. */
export const normalizeRelays = (relays: readonly unknown[]): string[] => [
  ...new Set(
    relays
      .map((r) => (typeof r === "string" ? tryNormalizeRelayUrl(r) : undefined))
      .filter((r): r is string => r !== undefined),
  ),
];

/**
 * Whether a socket opened to the normalised `relay` reaches that endpoint. A browser parses
 * the URL first (WHATWG: `new WebSocket(url)` connects to `new URL(url).href`), which resolves
 * dot segments, turns `\` into `/` and percent-encodes some characters; NIP-WP keeps path and
 * query byte for byte, so such a URL names an endpoint the browser cannot reach as is.
 */
const sameOnWire = (relay: string): boolean => {
  try {
    return tryNormalizeRelayUrl(new URL(relay).href) === relay;
  } catch {
    return false;
  }
};

const matches = (f: FetchFilter, e: NostrEvent): boolean =>
  (!f.ids || f.ids.includes(e.id)) &&
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey));

/**
 * Checks one candidate: its relay (normalised) is one of `asked`, the event has the NIP-01
 * shape and matches `filter`, its id is recomputed, and `verify` accepts its signature.
 * Returns a copy of the event (later changes to the candidate object cannot reach it), or
 * `undefined`. Never throws.
 */
export const verifyFetched = async (
  candidate: unknown,
  filter: FetchFilter,
  asked: readonly string[],
  verify: Verifier,
): Promise<FetchedEvent | undefined> => {
  if (typeof candidate !== "object" || candidate === null) {
    return undefined;
  }
  const { event: e, relay } = candidate as { event?: unknown; relay?: unknown };
  const from = typeof relay === "string" ? tryNormalizeRelayUrl(relay) : undefined;
  if (!from || !normalizeRelays(asked).includes(from) || !isEventShape(e)) {
    return undefined;
  }
  const event = copyEvent(e);
  return matches(filter, event) && (await checkEvent(verify, event))
    ? { event, relay: from }
    : undefined;
};

/** At most this many candidates are looked at per query (a fetcher that never ends). */
const MAX_CANDIDATES = 1000;

/**
 * Queries `fetcher` and returns the events that pass `verifyFetched` (with `opts.verify`),
 * deduplicated by id in arrival order (an invalid candidate is dropped and the search
 * continues). With `first`, stops at the first valid one. Always ends: after `timeoutMs`
 * (also while the fetcher or the verifier hangs), when `signal` aborts, when the fetcher ends
 * or throws (what was verified until then is kept). The fetcher's signal is aborted at the end.
 */
export const queryVerified = async (
  fetcher: EventFetcher,
  filter: FetchFilter,
  relays: readonly string[],
  opts: { timeoutMs: number; verify: Verifier; first?: boolean; signal?: AbortSignal },
): Promise<FetchedEvent[]> => {
  // A relay the browser would reach under another URL is not queried.
  const asked = normalizeRelays(relays).filter(sameOnWire);
  const out: FetchedEvent[] = [];
  if (asked.length === 0 || opts.signal?.aborted) {
    return out;
  }
  const ctl = new AbortController();
  let stop: () => void = () => {};
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
  });
  const timer = setTimeout(stop, opts.timeoutMs);
  opts.signal?.addEventListener("abort", stop);
  let it: AsyncIterator<FetchCandidate> | undefined;
  try {
    it = fetcher
      .query(structuredClone(filter), [...asked], { signal: ctl.signal })
      [Symbol.asyncIterator]();
    const seen = new Set<string>();
    for (let n = 0; n < MAX_CANDIDATES; n++) {
      const next = it.next();
      next.catch(() => undefined);
      const r = await Promise.race([next, stopped]);
      if (!r || r.done) {
        break;
      }
      const v = seen.has((r.value?.event as { id?: unknown } | undefined)?.id as string)
        ? undefined
        : await Promise.race([verifyFetched(r.value, filter, asked, opts.verify), stopped]);
      if (v) {
        seen.add(v.event.id);
        out.push(v);
        if (opts.first) {
          break;
        }
      }
    }
  } catch {
    // A throwing fetcher ends the search with what was verified.
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", stop);
    ctl.abort();
    try {
      it?.return?.()?.catch(() => undefined);
    } catch {
      // Best effort.
    }
  }
  return out;
};

/**
 * NIP-65 read relays of a (verified) `kind:10002` event: `r` tags without a marker or marked
 * `read`, normalised and deduplicated.
 */
export const nip65ReadRelays = (event: Pick<NostrEvent, "kind" | "tags">): string[] =>
  event.kind !== KIND.relayList
    ? []
    : normalizeRelays(
        event.tags
          .filter((t) => t[0] === "r" && (t[2] === undefined || t[2] === "read"))
          .map((t) => t[1]),
      );

/** The NIP-11 HTTP URL of a relay URL (`wss:` → `https:`, `ws:` → `http:`). */
export const nip11Url = (relay: string): string | undefined => {
  const n = tryNormalizeRelayUrl(relay);
  return n?.replace(/^ws/, "http");
};

/** At most this many attached relays are checked. */
const MAX_ATTACHED = 20;

/**
 * Attached relays confirmed per NIP-WP Discovery: the relay's NIP-11 `push_gateway` has the
 * gateway's origin, and the gateway's `attached_relays` lists the relay (normalised). `fetchNip11`
 * gets the HTTP URL and returns the parsed document; any failure means not confirmed.
 */
export const confirmAttachedRelays = async (
  origin: string,
  attachedRelays: readonly unknown[],
  fetchNip11: (url: string) => Promise<unknown>,
): Promise<string[]> => {
  const listed = normalizeRelays(attachedRelays).filter(sameOnWire).slice(0, MAX_ATTACHED);
  const confirmed = await Promise.all(
    listed.map(async (relay) => {
      try {
        const doc = await fetchNip11(nip11Url(relay) as string);
        const back = (doc as { push_gateway?: unknown } | null)?.push_gateway;
        return typeof back === "string" && new URL(back).origin === origin;
      } catch {
        return false;
      }
    }),
  );
  return listed.filter((_, i) => confirmed[i]);
};

/** Larger NIP-11 documents are not read (not confirmed). */
const MAX_NIP11_BYTES = 64 * 1024;

/**
 * A `fetchNip11` on `fetch`: `Accept: application/nostr+json`, bounded by `timeoutMs`. Only the
 * relay's own URL counts: a redirect is an error. At most 64 KiB of the body are read (with or
 * without `Content-Length`); a larger body is cancelled and is an error.
 */
export const nip11Fetch =
  (fetchFn: typeof fetch, timeoutMs: number) =>
  async (url: string): Promise<unknown> => {
    const res = await fetchFn(url, {
      headers: { Accept: "application/nostr+json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = res.body?.getReader();
    if (!res.ok || res.redirected || !body) {
      // Not read: cancel it, so the connection does not stay busy until the timeout. Not awaited:
      // a `cancel` that never settles must not hold the answer.
      body?.cancel().catch(() => {});
      throw new Error("NIP-11");
    }
    const chunks: BlobPart[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await body.read();
      if (done) {
        return JSON.parse(await new Blob(chunks).text());
      }
      bytes += value.length;
      if (bytes > MAX_NIP11_BYTES) {
        body.cancel().catch(() => {});
        throw new Error("NIP-11");
      }
      chunks.push(value);
    }
  };
