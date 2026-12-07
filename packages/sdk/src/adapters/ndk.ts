/**
 * NDK adapters: any NDK signer (private key, NIP-07, NIP-46) as a NIP-07-shaped signer, and an
 * `EventFetcher` on the app's NDK instance.
 */

import type NDK from "@nostr-dev-kit/ndk";
import {
  type NDKEvent,
  type NDKRelay,
  type NDKSigner,
  type NDKSubscription,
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

/** A NIP-04 payload is `<base64>?iv=<base64>`; a NIP-44 one is plain base64, so has no `?`. */
const isNip04 = (payload: string): boolean => payload.includes("?iv=");

const NOT_NIP44 = "this NDK signer used NIP-04 for a NIP-44 operation (needs a newer NDK)";

/**
 * Any NDK signer as a NIP-07-shaped one. Some NDK versions ignore the `"nip44"` argument and
 * use NIP-04: the private-key and NIP-07 signers of 2.10.0, `NDKNip46Signer` up to 2.11.0.
 * There `nip44.encrypt` rejects instead of returning NIP-04 output, and `nip44.decrypt` never
 * takes a NIP-04 payload.
 */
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
    // Checked on the result, so it holds for every signer class and version.
    encrypt: async (pubkey, plaintext) => {
      const payload = await signer.encrypt(new NDKUser({ pubkey }), plaintext, "nip44");
      if (isNip04(payload)) {
        throw new Error(NOT_NIP44);
      }
      return payload;
    },
    decrypt: async (pubkey, ciphertext) => {
      if (isNip04(ciphertext)) {
        throw new Error("not a NIP-44 payload");
      }
      return signer.decrypt(new NDKUser({ pubkey }), ciphertext, "nip44");
    },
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
 * is reported with the URL NDK gives for the relay it came from. A subscription is created
 * unstarted and started only if it targets exactly the asked relay, so no REQ goes anywhere
 * else: up to NDK 2.13.0 (which ignores `relayUrls`) nothing is sent at all. Two NDK features
 * that would send these filters to other relays are off for these subscriptions: the pool
 * monitor (it subscribes open subscriptions to relays that connect later, whatever their relay
 * set) and the outbox model's lookup of the filter's authors on the outbox relays. Both are NDK
 * internals (`startPoolMonitor`, `outboxTracker`); with an NDK that lacks either one nothing is
 * sent.
 *
 * Needs NDK >= 2.17.1 (the peer range is wider for `ndkSigner`). 2.13.1 to 2.15 ask the
 * approved relay but return nothing; 2.16 lets a forged first copy hide the genuine one. All
 * fail closed (nothing is accepted unverified), but taps end as not found.
 */
export const ndkFetcher = (ndk: NDK): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      let open = relays.length;
      if (open === 0) {
        end();
      }
      const subs: NDKSubscription[] = [];
      const stopAll = () => {
        for (const sub of subs) {
          sub.stop();
        }
      };
      const ask = (relay: string): void => {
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
          return;
        }
        const take = (e: NDKEvent | object, from: NDKRelay | undefined, cached?: boolean) => {
          if (from?.url && !cached) {
            push({ event: "rawEvent" in e ? e.rawEvent() : e, relay: from.url });
          }
        };
        // NDK's outbox model looks up the relay lists of a filter's authors on its outbox relays
        // (a REQ with the account's pubkey to relays that are not approved). Off for this call:
        // `subscribe` is synchronous, so nothing else of the app runs meanwhile. An NDK without
        // this property (a renamed internal) is not asked: it could not be switched off.
        const app = ndk as unknown as { outboxTracker?: unknown };
        if (!("outboxTracker" in app)) {
          done();
          return;
        }
        const tracker = app.outboxTracker;
        app.outboxTracker = undefined;
        let sub: NDKSubscription;
        try {
          // Not started (up to NDK 2.13 the third argument is the relay set, the fourth autoStart).
          sub = ndk.subscribe(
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
            false,
            false,
          );
        } finally {
          app.outboxTracker = tracker;
        }
        // NDK's pool monitor would add every relay that connects to the pool later on to this
        // subscription (it ignores the relay set), sending it the REQ: it is never started. A
        // subscription without it (a renamed internal) is not started either.
        const monitored = sub as unknown as { startPoolMonitor?: unknown };
        const targets = (sub.relaySet as { relayUrls?: unknown } | undefined)?.relayUrls;
        if (
          typeof monitored.startPoolMonitor !== "function" ||
          !Array.isArray(targets) ||
          targets.length !== 1 ||
          targets[0] !== ndkUrl
        ) {
          sub.stop();
          done();
          return;
        }
        monitored.startPoolMonitor = () => {};
        subs.push(sub);
        sub.start();
      };
      try {
        relays.forEach(ask);
      } catch (e) {
        // `feed` ends the query; what was already started must not stay open.
        stopAll();
        throw e;
      }
      return stopAll;
    }),
});
