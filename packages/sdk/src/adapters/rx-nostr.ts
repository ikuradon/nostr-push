/**
 * rx-nostr adapters: an `EventSigner` (e.g. `seckeySigner`, `nip07Signer`) as a NIP-07-shaped
 * signer, and an `EventFetcher` on the app's rx-nostr connections.
 */
import {
  type EventTemplate,
  type Nip07Signer,
  type NostrEvent,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import { createRxBackwardReq, type EventSigner, type RxNostr } from "rx-nostr";
import { feed } from "../feed.ts";
import type { EventFetcher, FetchCandidate } from "../relays.ts";

export const rxNostrSigner = (signer: EventSigner): Nip07Signer => ({
  getPublicKey: () => signer.getPublicKey(),
  signEvent: async (t: EventTemplate) =>
    (await signer.signEvent({
      kind: t.kind,
      created_at: t.created_at,
      tags: t.tags,
      content: t.content,
    })) as NostrEvent,
});

/**
 * rx-nostr's normal form of a relay URL (its internal `normalizeRelayUrl`, the same from 3.0 to
 * 3.7, not exported): what it connects to and reports as `packet.from`.
 */
const rxNostrUrl = (url: string): string => {
  const u = new URL(url.trim());
  const keep = (f: (s: string) => string, s: string) => {
    try {
      return f(s);
    } catch {
      return s;
    }
  };
  u.hash = "";
  u.pathname = keep(decodeURI, u.pathname);
  u.pathname = u.pathname.replace(/\/$/, "");
  u.hostname = u.hostname.replace(/\.$/, "");
  u.searchParams.sort();
  u.search = keep(decodeURIComponent, u.search);
  const s = u.toString();
  return u.search ? s : s.replace(/\/$/, "");
};

/**
 * Fetches through rx-nostr: a backward REQ on exactly the relays the SDK asked, yielding each
 * packet with `packet.from`; unsubscribes (CLOSE) on abort. `rxNostr` may be a getter for apps
 * that create it lazily (cold taps); `undefined` yields nothing. The SDK verifies every event
 * itself. These are the app's connections, so the app's NIP-42 AUTH policy applies (e.g.
 * `authenticator`).
 *
 * Only the approved endpoint is asked. rx-nostr connects to its own form of a URL (no `/` at
 * the end of a path, a sorted and decoded query), which can be another endpoint under NIP-WP;
 * such a relay is skipped (nothing is sent to it). The relays are given both as
 * `on: { relays }` (rx-nostr >= 3.4) and as the older `relays` option (3.0 to 3.3), so no
 * version queries the app's default relays. Needs rx-nostr >= 3.4.0: older versions ask the
 * approved relays, but 3.0.0 to 3.3.0 end the query before their events arrive (nothing is
 * found) and 3.3.1 to 3.3.4 may return them.
 */
export const rxNostrFetcher = (rxNostr: RxNostr | (() => RxNostr | undefined)): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      const targets = relays.flatMap((relay) => {
        try {
          const url = rxNostrUrl(relay);
          const asked = tryNormalizeRelayUrl(relay);
          return asked && tryNormalizeRelayUrl(url) === asked ? [url] : [];
        } catch {
          return [];
        }
      });
      const rx =
        targets.length > 0 ? (typeof rxNostr === "function" ? rxNostr() : rxNostr) : undefined;
      if (!rx) {
        end();
        return undefined;
      }
      const req = createRxBackwardReq();
      const sub = rx.use(req, { on: { relays: targets }, relays: targets }).subscribe({
        next: (packet) => push({ event: packet.event, relay: packet.from }),
        complete: end,
        error: end,
      });
      req.emit({ ...filter });
      req.over();
      return () => sub.unsubscribe();
    }),
});
