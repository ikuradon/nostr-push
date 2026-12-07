/**
 * Cold-tap routing (NIP-WP "Client rules"): the Service Worker stores the full routing of a
 * shown notification under an opaque id and opens `#nostr-push-tap=<id>`. The app takes that
 * record, fetches the event by `id` from relays the user approved, and checks it before any
 * in-app use.
 */
import {
  isEventShape,
  kindMatchesCategory,
  type NostrEvent,
  tryNormalizeRelayUrl,
  verifyEvent,
} from "@nostr-push/protocol";
import {
  type NotificationRouting,
  type RecordStore,
  TAP_TTL_SECONDS,
  tapKey,
} from "@nostr-push/sw/store";
import { checkEvent, copyEvent, type Verifier } from "./verifier.ts";

export const TAP_FRAGMENT_PARAM = "nostr-push-tap";

export interface StoredTap extends NotificationRouting {
  shownAt: number;
}

/** Reads the tap id from a URL fragment such as `location.hash`. */
export const tapIdFromHash = (hash: string): string | undefined => {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get(TAP_FRAGMENT_PARAM);
  return id && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? id : undefined;
};

/**
 * Returns and removes the stored routing for a tap; prunes expired tap records. With
 * `store.updateValue` the record is claimed atomically first, so of several pages (tabs)
 * taking the same tap at once only one gets it; the others get `undefined`.
 */
export const takeNotificationTap = async (
  store: RecordStore,
  id: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<StoredTap | undefined> => {
  const key = tapKey(id);
  let tap: (StoredTap & { claimed?: true }) | undefined;
  if (store.updateValue) {
    // Only the caller whose update wrote the claim gets the record.
    const claim = await store.updateValue<StoredTap & { claimed?: true }>(key, (cur) => {
      tap = cur;
      return cur && !cur.claimed ? { ...cur, claimed: true } : undefined;
    });
    if (!claim.written) {
      tap = undefined;
    }
  } else {
    tap = await store.getValue<StoredTap>(key);
  }
  await store.deleteValue(key);
  for (const { key, value } of await store.listValues<StoredTap>("tap\n")) {
    if (now - value.shownAt > TAP_TTL_SECONDS) {
      await store.deleteValue(key);
    }
  }
  if (!tap || now - tap.shownAt > TAP_TTL_SECONDS) {
    return undefined;
  }
  return tap;
};

export type TapCheckFailure = "relay" | "id" | "signature" | "recipient" | "kind" | "category";
export type TapCheckResult = { ok: true } | { ok: false; reason: TapCheckFailure };

type TapRouting = Pick<NotificationRouting, "id" | "to" | "kind" | "category">;
interface TapCheckOptions {
  fetchedFrom: string;
  approvedRelays: readonly string[];
}

/** The checks around the signature: relay and id before it, recipient, kind, category after. */
const tapChecks = (
  routing: TapRouting,
  event: NostrEvent,
  opts: TapCheckOptions,
): [TapCheckFailure | undefined, () => TapCheckFailure | undefined] => {
  const from = tryNormalizeRelayUrl(opts.fetchedFrom);
  const before =
    !from || !opts.approvedRelays.some((r) => tryNormalizeRelayUrl(r) === from)
      ? "relay"
      : !routing.id || event.id !== routing.id
        ? "id"
        : undefined;
  const after = (): TapCheckFailure | undefined =>
    !routing.to || !event.tags.some((t) => t[0] === "p" && t[1] === routing.to)
      ? "recipient"
      : routing.kind !== undefined && routing.kind !== event.kind
        ? "kind"
        : !routing.category || !kindMatchesCategory(event.kind, routing.category)
          ? "category"
          : undefined;
  return [before, after];
};

const result = (reason: TapCheckFailure | undefined): TapCheckResult =>
  reason ? { ok: false, reason } : { ok: true };

/**
 * `checkTappedEvent` with an injected verifier (always asynchronous; the id is recomputed
 * by the SDK, `verify` checks the signature). Uses no curve code itself.
 */
export const checkTappedEventWith = async (
  routing: TapRouting,
  given: NostrEvent,
  opts: TapCheckOptions,
  verify: Verifier,
): Promise<TapCheckResult> => {
  // One snapshot: what the checks after the (async) verifier read cannot change meanwhile.
  const event = isEventShape(given) ? copyEvent(given) : given;
  const [before, after] = tapChecks(routing, event, opts);
  if (before) {
    return result(before);
  }
  return result((await checkEvent(verify, event)) ? after() : "signature");
};

/**
 * Checks a fetched event against the tapped notification: fetched from an approved relay
 * (`relay` in routing is only a hint), same id, valid signature, a `p` tag for `to`, the
 * notified kind, and a kind that belongs to `category` (`reply` and `mention` are one class).
 * On failure show generic text and sync notifications for `to`. Without `verify` the
 * built-in verifier is used and the result is immediate; with `verify` (design §17) the
 * result is a promise.
 */
export function checkTappedEvent(
  routing: TapRouting,
  event: NostrEvent,
  opts: TapCheckOptions & { verify?: undefined },
): TapCheckResult;
export function checkTappedEvent(
  routing: TapRouting,
  event: NostrEvent,
  opts: TapCheckOptions & { verify: Verifier },
): Promise<TapCheckResult>;
export function checkTappedEvent(
  routing: TapRouting,
  event: NostrEvent,
  opts: TapCheckOptions & { verify?: Verifier | undefined },
): TapCheckResult | Promise<TapCheckResult>;
export function checkTappedEvent(
  routing: TapRouting,
  event: NostrEvent,
  opts: TapCheckOptions & { verify?: Verifier | undefined },
): TapCheckResult | Promise<TapCheckResult> {
  if (opts.verify) {
    return checkTappedEventWith(routing, event, opts, opts.verify);
  }
  const [before, after] = tapChecks(routing, event, opts);
  return result(before ?? (verifyEvent(event) ? after() : "signature"));
}

/** What a checked tapped event leads to: the event itself, or the event it refers to. */
export interface TapTarget {
  id: string;
  relation: "self" | "referenced";
}

/**
 * The in-app target of a checked event: `reply`/`mention` → the event itself;
 * `reaction`/`repost`/`zap` → its last valid hex `e` tag; anything else → none.
 */
export const tapTarget = (
  event: Pick<NostrEvent, "id" | "tags">,
  category: string | undefined,
): TapTarget | undefined => {
  if (category === "reply" || category === "mention") {
    return { id: event.id, relation: "self" };
  }
  if (category === "reaction" || category === "repost" || category === "zap") {
    const id = event.tags.findLast((t) => t[0] === "e" && /^[0-9a-f]{64}$/.test(t[1] ?? ""))?.[1];
    return id ? { id, relation: "referenced" } : undefined;
  }
  return undefined;
};
