/**
 * nostr-tools adapters: a secret key as a NIP-07-shaped signer, and an `EventFetcher` on a
 * `SimplePool`.
 */
import {
  type EventTemplate,
  type Nip07Signer,
  type NostrEvent,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import type { AbstractSimplePool } from "nostr-tools/abstract-pool";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { normalizeURL } from "nostr-tools/utils";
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
 * verifies every event itself. With the app's pool, its `automaticallyAuth` applies.
 *
 * Only the approved endpoint is asked. The pool connects to its own form of a URL
 * (`normalizeURL`: no `/` at the end of a path, a sorted query, one `/` for `//`), which can be
 * another endpoint under NIP-WP; such a relay is skipped (nothing is sent to it). Events are
 * reported with the URL the pool subscribes to. Needs nostr-tools >= 2.12.0 (`subscribeEose`;
 * before it nothing is sent and the query ends with nothing).
 */
export const nostrToolsFetcher = (pool?: AbstractSimplePool): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      const targets = relays.flatMap((relay) => {
        try {
          const url = normalizeURL(relay);
          const asked = tryNormalizeRelayUrl(relay);
          return asked && tryNormalizeRelayUrl(url) === asked ? [url] : [];
        } catch {
          return [];
        }
      });
      const p = pool ?? new SimplePool();
      let open = targets.length;
      if (open === 0 || typeof p.subscribeEose !== "function") {
        end();
        return undefined;
      }
      const closers: ReturnType<AbstractSimplePool["subscribeEose"]>[] = [];
      const closeAll = () => {
        // `close` waits for the connections; an own pool is closed after the CLOSEs went out.
        void Promise.allSettled(closers.map((c) => c.close())).then(() => {
          if (!pool) {
            p.destroy();
          }
        });
      };
      try {
        for (const url of targets) {
          closers.push(
            p.subscribeEose(
              [url],
              { ...filter },
              {
                onevent: (event) => push({ event, relay: url }),
                onclose: () => {
                  if (--open === 0) {
                    end();
                  }
                },
              },
            ),
          );
        }
      } catch (e) {
        // `feed` ends the query; what was already subscribed must not stay open.
        closeAll();
        throw e;
      }
      return closeAll;
    }),
});
