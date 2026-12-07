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
  tryNormalizeRelayUrl,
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
 * Only the approved endpoint is asked. NDK connects to its own form of a URL (it adds a `/`
 * after a path: `wss://r.example/nostr` becomes `wss://r.example/nostr/`, another endpoint
 * under NIP-WP); a relay that NDK's form changes is skipped (nothing is sent to it). Each event
 * is reported with the URL NDK gives for the relay it came from.
 *
 * Needs NDK >= 2.17.1 (the peer range is wider for `ndkSigner`). Up to 2.13 the REQ goes to
 * the app's other relays instead of the approved one; 2.14 and 2.15 ask the approved relay but
 * return nothing; 2.16 lets a forged first copy hide the genuine one. All fail closed (nothing
 * is accepted unverified), but taps end as not found.
 */
export const ndkFetcher = (ndk: NDK): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      let open = relays.length;
      if (open === 0) {
        end();
      }
      const subs = relays.map((relay) => {
        let closed = false;
        const done = () => {
          if (!closed) {
            closed = true;
            if (--open === 0) {
              end();
            }
          }
        };
        let ndkUrl: string | undefined;
        try {
          ndkUrl = normalizeRelayUrl(relay);
        } catch {
          // Not a URL NDK can use.
        }
        const asked = tryNormalizeRelayUrl(relay);
        if (!ndkUrl || !asked || tryNormalizeRelayUrl(ndkUrl) !== asked) {
          done();
          return undefined;
        }
        const take = (e: NDKEvent | object, from: NDKRelay | undefined, cached?: boolean) => {
          if (from?.url && !cached) {
            push({ event: "rawEvent" in e ? e.rawEvent() : e, relay: from.url });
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
          sub?.stop();
        }
      };
    }),
});
