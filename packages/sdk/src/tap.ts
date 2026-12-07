/**
 * Cold-tap routing (NIP-WP "Client rules"): the Service Worker stores the full routing of a
 * shown notification under an opaque id and opens `#nostr-push-tap=<id>`. The app takes that
 * record, fetches the event by `id` from relays the user approved, and checks it before any
 * in-app use.
 */
import {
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

export const TAP_FRAGMENT_PARAM = "nostr-push-tap";

export interface StoredTap extends NotificationRouting {
  shownAt: number;
}

/** Reads the tap id from a URL fragment such as `location.hash`. */
export const tapIdFromHash = (hash: string): string | undefined => {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get(TAP_FRAGMENT_PARAM);
  return id && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? id : undefined;
};

/** Returns and removes the stored routing for a tap; prunes expired tap records. */
export const takeNotificationTap = async (
  store: RecordStore,
  id: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<StoredTap | undefined> => {
  const tap = await store.getValue<StoredTap>(tapKey(id));
  await store.deleteValue(tapKey(id));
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

/**
 * Checks a fetched event against the tapped notification: fetched from an approved relay
 * (`relay` in routing is only a hint), same id, valid signature, a `p` tag for `to`, the
 * notified kind, and a kind that belongs to `category` (`reply` and `mention` are one class).
 * On failure show generic text and sync notifications for `to`.
 */
export const checkTappedEvent = (
  routing: Pick<NotificationRouting, "id" | "to" | "kind" | "category">,
  event: NostrEvent,
  opts: { fetchedFrom: string; approvedRelays: readonly string[] },
): { ok: true } | { ok: false; reason: TapCheckFailure } => {
  const from = tryNormalizeRelayUrl(opts.fetchedFrom);
  if (!from || !opts.approvedRelays.some((r) => tryNormalizeRelayUrl(r) === from)) {
    return { ok: false, reason: "relay" };
  }
  if (!routing.id || event.id !== routing.id) {
    return { ok: false, reason: "id" };
  }
  if (!verifyEvent(event)) {
    return { ok: false, reason: "signature" };
  }
  if (!routing.to || !event.tags.some((t) => t[0] === "p" && t[1] === routing.to)) {
    return { ok: false, reason: "recipient" };
  }
  if (routing.kind !== undefined && routing.kind !== event.kind) {
    return { ok: false, reason: "kind" };
  }
  if (!routing.category || !kindMatchesCategory(event.kind, routing.category)) {
    return { ok: false, reason: "category" };
  }
  return { ok: true };
};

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
