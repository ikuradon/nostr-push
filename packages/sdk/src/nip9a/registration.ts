/** One relay's registration (`kind:30390`): what it says, what it covers, what may be shown of it. */
import {
  CATEGORY_KINDS,
  type Category,
  type EventTemplate,
  FILTER_GROUPS,
  type FilterGroup,
  gatewayOrigin,
  groupOfCategory,
  isCallbackUrl,
  KIND,
  type NostrEvent,
} from "@nostr-push/protocol";
import type { PublicCategory } from "../manager/types.ts";

/** The kinds a relay has to send, for each group that is enabled. */
export type Wanted = Partial<Record<FilterGroup, number[]>>;

/** `quotes` apart: the manager does not know that category, and leaves it out of its settings. */
export const wantedOf = (
  p: { categories: readonly PublicCategory[]; dm: boolean },
  quotes: boolean,
): Wanted => {
  const kinds = new Map<FilterGroup, Set<number>>();
  const on = [
    ...p.categories,
    ...(quotes ? ["quote" as const] : []),
    ...(p.dm ? ["dm" as const] : []),
  ];
  for (const c of on) {
    const group = groupOfCategory(c);
    kinds.set(group, new Set([...(kinds.get(group) ?? []), ...CATEGORY_KINDS[c]]));
  }
  return Object.fromEntries([...kinds].map(([g, set]) => [g, [...set].sort((a, b) => a - b)]));
};

/** Whether the settings a gateway holds have quotes on. */
export const hasQuotes = (p: { categories: readonly Category[] } | undefined): boolean =>
  p?.categories.includes("quote") === true;

export const groupsOf = (wanted: Wanted): FilterGroup[] => FILTER_GROUPS.filter((g) => wanted[g]);

/** Whether a revision with `kinds` sends all of a wanted group. */
export const sends = (kinds: readonly number[], wanted: Wanted, group: FilterGroup): boolean =>
  (wanted[group] ?? []).every((k) => kinds.includes(k));

const filterTags = (user: string, wanted: Wanted): string[][] =>
  groupsOf(wanted).map((g) => ["filter", JSON.stringify({ kinds: wanted[g], "#p": [user] })]);

export const registrationTemplate = (
  user: string,
  at: { url: string; d: string; callback: string },
  wanted: Wanted,
  createdAt: number,
): EventTemplate => ({
  kind: KIND.nip9aSubscription,
  created_at: createdAt,
  content: "",
  tags: [
    ["d", at.d],
    ["relay", at.url],
    ...filterTags(user, wanted),
    ["ignore_self"],
    ["include_event"],
    ["callback", at.callback],
  ],
});

/** Whether `event` asks for exactly what is wanted now. */
export const asksFor = (event: NostrEvent, wanted: Wanted): boolean =>
  JSON.stringify(event.tags.filter((t) => t[0] === "filter")) ===
  JSON.stringify(filterTags(event.pubkey, wanted));

/** The kinds in a registration's filters (one this SDK wrote). */
export const kindsOf = (event: NostrEvent): number[] =>
  event.tags
    .filter((t) => t[0] === "filter")
    .flatMap((t) => (JSON.parse(t[1] ?? "{}") as { kinds?: number[] }).kinds ?? []);

/** An address a relay can be given; `http` only on this machine, as for a gateway. */
export const usableCallback = (url: unknown): url is string => {
  if (typeof url !== "string" || !isCallbackUrl(url.replace(/^http:/, "https:"))) {
    return false;
  }
  try {
    gatewayOrigin(url);
    return true;
  } catch {
    return false;
  }
};

/** So much of the address in a text gives it away. */
const PIECE = 8;
const MAX_MESSAGE = 200;

/**
 * Somebody else's text, unless it quotes a piece of the secret address (relays name the address
 * that did not answer them). Compared without case: a host-minded relay may have lowered it.
 */
export const harmless = (text: unknown, callback: string): string | null => {
  if (typeof text !== "string" || text === "") {
    return null;
  }
  const lower = text.toLowerCase();
  for (const part of new URL(callback).pathname.toLowerCase().split("/")) {
    for (let i = 0; i + PIECE <= part.length; i++) {
      if (lower.includes(part.slice(i, i + PIECE))) {
        return null;
      }
    }
  }
  return text.slice(0, MAX_MESSAGE);
};
