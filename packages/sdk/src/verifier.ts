/**
 * The injectable signature check (design §17). Imports no curve code, so an app that brings
 * its own verifier does not ship the built-in one (`@nostr-push/sdk/verify`).
 */
import { getEventHash, isEventShape, type NostrEvent } from "@nostr-push/protocol";

/**
 * Checks an event's signature: `true` only if `sig` is a valid BIP-340 signature of `id` by
 * `pubkey` (checking the id too is allowed). A throw, a rejection or any result other than
 * `true` means invalid. Examples: `verifyEvent` from `@nostr-push/sdk/verify` or nostr-tools.
 */
export type Verifier = (event: NostrEvent) => boolean | Promise<boolean>;

/** A plain copy of an event's NIP-01 fields (each read once; later changes cannot reach it). */
export const copyEvent = (e: NostrEvent): NostrEvent => ({
  id: e.id,
  pubkey: e.pubkey,
  created_at: e.created_at,
  kind: e.kind,
  tags: e.tags.map((t) => [...t]),
  content: e.content,
  sig: e.sig,
});

/**
 * Whether `event` has the NIP-01 shape, its id is the hash of its content (recomputed by the
 * SDK whatever the verifier) and `verify` accepts it. The verifier gets a copy. Never throws.
 */
export const checkEvent = async (verify: Verifier, event: unknown): Promise<boolean> => {
  try {
    return (
      isEventShape(event) &&
      getEventHash(event) === event.id &&
      (await verify(copyEvent(event))) === true
    );
  } catch {
    return false;
  }
};
