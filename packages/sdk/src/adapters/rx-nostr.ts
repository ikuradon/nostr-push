/**
 * rx-nostr adapters: an `EventSigner` (e.g. `seckeySigner`, `nip07Signer`) as a NIP-07-shaped
 * signer, and an `EventFetcher` on the app's rx-nostr connections.
 */
import type { EventTemplate, Nip07Signer, NostrEvent } from "@nostr-push/protocol";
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
 * Fetches through rx-nostr: a backward REQ with `use(req, { on: { relays } })` on exactly the
 * relays the SDK asked, yielding each packet with `packet.from`; unsubscribes (CLOSE) on abort.
 * `rxNostr` may be a getter for apps that create it lazily (cold taps); `undefined` yields
 * nothing. The SDK verifies every event itself. These are the app's connections, so the app's
 * NIP-42 AUTH policy applies (e.g. `authenticator`). Needs rx-nostr >= 3.4.0 (`on: { relays }`;
 * before it the app's default relays would be queried, so nothing is found). rx-nostr reports
 * relays in its own form: an approved relay it rewrites (a path ending in `/`, an unsorted
 * query) is never matched (fail-closed).
 */
export const rxNostrFetcher = (rxNostr: RxNostr | (() => RxNostr | undefined)): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      const rx = typeof rxNostr === "function" ? rxNostr() : rxNostr;
      if (!rx || relays.length === 0) {
        end();
        return undefined;
      }
      const req = createRxBackwardReq();
      const sub = rx.use(req, { on: { relays: [...relays] } }).subscribe({
        next: (packet) => push({ event: packet.event, relay: packet.from }),
        complete: end,
        error: end,
      });
      req.emit({ ...filter });
      req.over();
      return () => sub.unsubscribe();
    }),
});
