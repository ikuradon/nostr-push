/**
 * nostr-tools adapters: a secret key as a NIP-07-shaped signer, and an `EventFetcher` on a
 * `SimplePool`.
 */
import type { EventTemplate, Nip07Signer, NostrEvent } from "@nostr-push/protocol";
import type { AbstractSimplePool } from "nostr-tools/abstract-pool";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { feed } from "../feed.ts";
import type { EventFetcher, FetchCandidate } from "../relays.ts";

export const nostrToolsSigner = (secretKey: Uint8Array): Nip07Signer => ({
  getPublicKey: async () => getPublicKey(secretKey),
  signEvent: async (t: EventTemplate) =>
    finalizeEvent(
      { kind: t.kind, created_at: t.created_at, tags: t.tags, content: t.content },
      secretKey,
    ) as NostrEvent,
  nip44: {
    encrypt: async (pubkey, plaintext) => encrypt(plaintext, getConversationKey(secretKey, pubkey)),
    decrypt: async (pubkey, ciphertext) =>
      decrypt(ciphertext, getConversationKey(secretKey, pubkey)),
  },
});

/**
 * Fetches with a nostr-tools pool: one `subscribeEose` per relay, so the source relay of every
 * event is known (a pool-wide subscription deduplicates across relays and hides it). Without
 * `pool`, a `SimplePool` is made per query and its relays are closed afterwards. The SDK
 * verifies every event itself. With the app's pool, its `automaticallyAuth` applies. Events
 * are reported with the asked URL (each subscription has one relay). Needs nostr-tools
 * >= 2.12.0 (`subscribeEose`; before it the query throws and ends with nothing).
 */
export const nostrToolsFetcher = (pool?: AbstractSimplePool): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      const p = pool ?? new SimplePool();
      let open = relays.length;
      if (open === 0) {
        end();
      }
      const closers = relays.map((relay) =>
        p.subscribeEose(
          [relay],
          { ...filter },
          {
            onevent: (event) => push({ event, relay }),
            onclose: () => {
              if (--open === 0) {
                end();
              }
            },
          },
        ),
      );
      return () => {
        // `close` waits for the connections; an own pool is closed after the CLOSEs went out.
        void Promise.allSettled(closers.map((c) => c.close())).then(() => {
          if (!pool) {
            p.destroy();
          }
        });
      };
    }),
});
