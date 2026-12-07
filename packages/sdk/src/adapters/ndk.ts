/**
 * NDK adapters: any NDK signer (private key, NIP-07, NIP-46) as a NIP-07-shaped signer, and an
 * `EventFetcher` on the app's NDK instance.
 */

import type NDK from "@nostr-dev-kit/ndk";
import {
  type NDKEvent,
  type NDKRelay,
  type NDKSigner,
  type NDKSubscriptionCacheUsage,
  NDKUser,
  normalizeRelayUrl,
} from "@nostr-dev-kit/ndk";
import {
  type EventTemplate,
  getEventHash,
  type Nip07Signer,
  type NostrEvent,
} from "@nostr-push/protocol";
import { feed } from "../feed.ts";
import type { EventFetcher, FetchCandidate } from "../relays.ts";

/** Any NDK signer as a NIP-07-shaped one. `nip44` needs NDK >= 2.10.1 (2.10.0 encrypts with NIP-04). */
export const ndkSigner = (signer: NDKSigner): Nip07Signer => ({
  getPublicKey: async () => (await signer.user()).pubkey,
  signEvent: async (t: EventTemplate): Promise<NostrEvent> => {
    const pubkey = (await signer.user()).pubkey;
    const unsigned = {
      kind: t.kind,
      created_at: t.created_at,
      tags: t.tags,
      content: t.content,
      pubkey,
    };
    const id = getEventHash(unsigned);
    const sig = await signer.sign({ ...unsigned, id });
    return { ...unsigned, id, sig };
  },
  nip44: {
    encrypt: (pubkey, plaintext) => signer.encrypt(new NDKUser({ pubkey }), plaintext, "nip44"),
    decrypt: (pubkey, ciphertext) => signer.decrypt(new NDKUser({ pubkey }), ciphertext, "nip44"),
  },
});

/**
 * Fetches with NDK: one subscription per relay the SDK asked (`relayUrls: [relay]`,
 * `exclusiveRelay`), relay-only (no cache), closed on that relay's EOSE or on abort. Per relay,
 * because an NDK subscription for `ids` ends once every id was seen once, so a forged first
 * copy from one relay would end the search before the genuine copy from another arrives.
 * NDK's own event checks are skipped for these subscriptions: NDK caches a failed signature by
 * event id, so a forged copy would make it drop the genuine one; the SDK verifies every copy
 * itself. An event without a relay (from NDK's cache) is never passed on: its source cannot be
 * told. NDK connects relays only once its pool is active (`ndk.connect()`). These are the
 * app's connections, so its NIP-42 AUTH policy applies.
 *
 * Needs NDK >= 2.17.1 (the peer range is wider for `ndkSigner`). Up to 2.15 a subscription
 * ignores `relayUrls` and `onEvent`: the REQ goes to the app's other relays, never to the
 * approved one, and nothing comes back; 2.16 lets a forged first copy hide the genuine one.
 * Both fail closed (nothing is accepted unverified), but every tap ends as not found.
 *
 * NDK rewrites relay URLs (it adds a trailing `/`, e.g. `wss://r.example/nostr` becomes
 * `wss://r.example/nostr/`). An event is reported with the URL the SDK asked for when it came
 * from the relay of that subscription (exclusive to it) in NDK's form of that URL; any other
 * relay is reported as NDK names it, so it is not approved.
 */
export const ndkFetcher = (ndk: NDK): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      let open = relays.length;
      if (open === 0) {
        end();
      }
      const subs = relays.map((relay) => {
        let ndkUrl: string | undefined;
        try {
          ndkUrl = normalizeRelayUrl(relay);
        } catch {
          // Reported as NDK names it.
        }
        const take = (e: NDKEvent | object, from: NDKRelay | undefined, cached?: boolean) => {
          if (from?.url && !cached) {
            push({
              event: "rawEvent" in e ? e.rawEvent() : e,
              relay: from.url === ndkUrl ? relay : from.url,
            });
          }
        };
        let closed = false;
        const done = () => {
          if (!closed) {
            closed = true;
            if (--open === 0) {
              end();
            }
          }
        };
        return ndk.subscribe(
          { ...filter },
          {
            relayUrls: [relay],
            exclusiveRelay: true,
            closeOnEose: true,
            groupable: false,
            cacheUsage: "ONLY_RELAY" as NDKSubscriptionCacheUsage,
            dontSaveToCache: true,
            skipVerification: true,
            skipValidation: true,
            onEvent: (e, r, _sub, cached) => take(e, r, cached),
            onEventDup: (e, r, _ms, _sub, cached) => take(e, r, cached),
            onEose: done,
            onClose: done,
          },
        );
      });
      return () => {
        for (const sub of subs) {
          sub.stop();
        }
      };
    }),
});
