/**
 * On which relays a registration is watched, from its settings and its lists (NIP-WP
 * "Registration API", GUIDE §1.14, pure).
 */
import {
  type FilterGroup,
  KIND,
  type NostrEvent,
  normalizeRelayUrl,
  type SourceName,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { SubscriptionRow } from "../db.ts";
import { categoriesOf, type Switches } from "../opt-in.ts";
import { isBlocked } from "./blocked.ts";
import { checkRelayUrl } from "./connection.ts";

const BLOCKED = "this relay does not want to be watched";

/** Addresses looked at in a list. */
const MAX_LISTED = 100;

/**
 * What a registration has read at a relay. `post` (GUIDE §1.16) stands apart from the filter groups of the
 * NIP: it asks for other people than the user, and never brings the gateway to a relay.
 */
export type Group = FilterGroup | "post";

export const isFilterGroup = (g: Group): g is FilterGroup => g !== "post";

export interface Watched {
  sources: SourceName[];
  groups: Group[];
}

/** A relay of the user's lists that is not read. */
export interface LeftOut extends Watched {
  message: string | null;
}

export interface WatchedRelays {
  watch: Map<string, Watched>;
  leftOut: Map<string, LeftOut>;
}

/** The groups a registration's categories need. */
export const enabledGroups = (
  sub: Pick<SubscriptionRow, "preferences">,
  config: Switches,
): Group[] => {
  const categories = categoriesOf(sub.preferences, config);
  return [
    ...(categories.some((c) => c !== "dm" && c !== "post") ? (["public"] as const) : []),
    ...(categories.includes("dm") ? (["dm"] as const) : []),
    ...(categories.includes("post") ? (["post"] as const) : []),
  ];
};

/** The relays a list names, in its order: `kind:10002` where the user reads, or `kind:10050`. */
export const listedRelays = (list: NostrEvent | undefined): string[] => {
  const urls = (list?.tags ?? [])
    .filter(([name, , marker]) =>
      list?.kind === KIND.relayList
        ? name === "r" && (!marker || marker === "read")
        : name === "relay",
    )
    .slice(0, MAX_LISTED)
    .map(([, url]) => tryNormalizeRelayUrl(url ?? ""));
  return [...new Set(urls.filter((u) => u !== undefined))];
};

type Settings = Pick<
  GatewayConfig,
  | "attachedRelays"
  | "watchExternal"
  | "externalDm"
  | "fallbackRelays"
  | "blockedRelays"
  | "allowInsecureEndpoints"
  | "limits"
  | "zaps"
  | "posts"
>;

/** Why the gateway may not open a relay that a user names, if so. */
const refusal = (url: string, config: Settings): string | undefined => {
  try {
    if (!config.attachedRelays.includes(url)) {
      checkRelayUrl(url, config.allowInsecureEndpoints);
    }
    return isBlocked(url, config.blockedRelays) ? BLOCKED : undefined;
  } catch (e) {
    return e instanceof Error ? e.message : "relay URL refused";
  }
};

/** Whether a registration turned a source on that lies outside the gateway's own relays. */
export const readsOutside = (
  { relays }: Pick<SubscriptionRow, "relays">,
  { watchExternal, limits }: Pick<GatewayConfig, "watchExternal" | "limits">,
): boolean =>
  watchExternal &&
  (relays.nip65_read ||
    relays.dm_relays ||
    relays.fallback ||
    (relays.extra.length > 0 && limits.max_extra_relays > 0));

export const watchedRelays = (
  sub: Pick<SubscriptionRow, "preferences" | "relays">,
  listOf: (kind: number) => NostrEvent | undefined,
  config: Settings,
): WatchedRelays => {
  const { attached, nip65_read, dm_relays, extra, fallback } = sub.relays;
  const enabled = enabledGroups(sub, config);
  /** What everybody may read. */
  const open = enabled.filter((g) => g !== "dm");
  const watch: WatchedRelays["watch"] = new Map();
  const leftOut: WatchedRelays["leftOut"] = new Map();
  const add = (w: Watched, source: SourceName | undefined, groups: readonly Group[]): void => {
    if (source !== undefined && !w.sources.includes(source)) {
      w.sources.push(source);
    }
    w.groups.push(...groups.filter((g) => !w.groups.includes(g)));
  };
  const read = (url: string, source: SourceName, groups: readonly Group[]): void => {
    const w = watch.get(url) ?? { sources: [], groups: [] };
    add(w, source, groups);
    watch.set(url, w);
  };
  if (attached) {
    for (const url of config.attachedRelays) {
      read(url, "attached", enabled);
    }
  }
  if (!readsOutside(sub, config)) {
    return { watch, leftOut };
  }
  const max = config.limits.max_read_relays;
  for (const [source, groups, kind, on] of [
    ["nip65_read", open, KIND.relayList, nip65_read],
    [
      "dm_relays",
      enabled.filter((g) => g === "dm"),
      KIND.dmRelayList,
      dm_relays && config.externalDm,
    ],
  ] as const) {
    if (groups.length === 0) {
      continue;
    }
    let places = 0;
    for (const url of listedRelays(listOf(kind))) {
      const refused = refusal(url, config);
      if (on && refused === undefined && places < max) {
        places++;
        read(url, source, groups);
      } else {
        const message =
          refused ?? (on ? `this server watches the first ${max} relays of a list` : null);
        const l = leftOut.get(url) ?? { sources: [], groups: [], message };
        add(l, on ? source : undefined, groups);
        leftOut.set(url, l);
      }
    }
  }
  // The client named these one by one, and none of them stands in a list.
  const named = open.length > 0 ? extra.slice(0, config.limits.max_extra_relays) : [];
  for (const url of new Set(named.map(normalizeRelayUrl))) {
    const message = refusal(url, config);
    if (message === undefined) {
      read(url, "extra", open);
    } else {
      const l = leftOut.get(url) ?? { sources: [], groups: [], message };
      add(l, "extra", open);
      leftOut.set(url, l);
    }
  }
  if (fallback && open.length > 0) {
    for (const url of config.fallbackRelays) {
      read(url, "fallback", open);
    }
  }
  // What one source leaves out another may read.
  for (const [url, { groups }] of leftOut) {
    const rest = groups.filter((g) => !watch.get(url)?.groups.includes(g));
    if (rest.length === 0) {
      leftOut.delete(url);
    } else {
      groups.splice(0, groups.length, ...rest);
    }
  }
  return { watch, leftOut };
};
