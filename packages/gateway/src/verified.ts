/**
 * Checks the signature of an event once, however many relays bring it (GUIDE §1.14): it costs a
 * millisecond or two, and a post for one user comes from each of their relays.
 */
import { getEventHash, isEventShape, type NostrEvent, verifyEvent } from "@nostr-push/protocol";

/** Ids remembered: more than come in while the slowest relay catches up. */
const MAX_IDS = 20000;

export class Verifier {
  /** Ids of events whose signature held, oldest first. */
  readonly #held = new Set<string>();
  /** Signatures checked. */
  checks = 0;

  /** Whether an event is what its author signed, as `verifyEvent` says. */
  readonly holds = (raw: unknown): raw is NostrEvent => {
    if (!isEventShape(raw)) {
      return false;
    }
    if (this.#held.has(raw.id)) {
      // The id names everything but the signature, so a copy that makes the same id is the event
      // that was checked. By its id alone a relay could pass off anything for it.
      return getEventHash(raw) === raw.id;
    }
    this.checks++;
    // Only now is the id worth remembering: a forged event that comes first must not stand for
    // the real one.
    if (!verifyEvent(raw)) {
      return false;
    }
    if (this.#held.size >= MAX_IDS) {
      this.#held.delete(this.#held.values().next().value as string);
    }
    this.#held.add(raw.id);
    return true;
  };
}
