/** Preference/relay defaults and checks against advertised metadata (NIP-WP "Create"). */
import {
  CATEGORIES,
  type Category,
  type FromValue,
  LEGACY_FROM_OFF,
  type SourceName,
} from "./constants.ts";
import { normalizeRelayUrl } from "./relay-url.ts";
import type {
  AdvertisedPreferences,
  GatewayLimits,
  GatewayMetadata,
  Preferences,
  PreferencesInput,
  Relays,
  RelaysInput,
} from "./types.ts";

/**
 * Fills defaults: categories = all advertised in `categories` except `dm`, and never one of
 * `opt_in_categories`; from `all`; no mutes; public list on.
 */
export const fillPreferences = (
  input: PreferencesInput | undefined,
  advertised: AdvertisedPreferences,
): Preferences => ({
  categories:
    input?.categories !== undefined
      ? [...new Set(input.categories)]
      : (advertised.categories.filter(
          (c) => c !== "dm" && (CATEGORIES as readonly string[]).includes(c),
        ) as Category[]),
  from: input?.from ?? "all",
  mutes: input?.mutes ?? {},
  public_mute_list: input?.public_mute_list ?? true,
});

/**
 * The legacy `from` value `none` ("category off") as NIP-WP says it now: every public category
 * it names leaves `categories` and its entry leaves `from` (a single `none` becomes `all`).
 * `dm` takes no sender filter, so a `none` for it is dropped and `dm` stays. Preferences
 * without `none` come back unchanged (the same object). A gateway stores
 * `dropLegacyOff(fillPreferences(...))`; clients never send `none`.
 */
export const dropLegacyOff = (prefs: Preferences): Preferences => {
  const from: unknown = prefs.from;
  const map = typeof from === "object" && from !== null ? (from as Record<string, unknown>) : null;
  if (
    !Array.isArray(prefs.categories) ||
    (map ? !Object.values(map).includes(LEGACY_FROM_OFF) : from !== LEGACY_FROM_OFF)
  ) {
    return prefs;
  }
  return {
    ...prefs,
    categories: prefs.categories.filter(
      (c) => c === "dm" || (map ? map[c] : from) !== LEGACY_FROM_OFF,
    ),
    from: map
      ? (Object.fromEntries(
          Object.entries(map).filter(([, v]) => v !== LEGACY_FROM_OFF),
        ) as Preferences["from"])
      : "all",
  };
};

/** Fills defaults: `attached` true, other sources off or empty. */
export const fillRelays = (input: RelaysInput | undefined): Relays => ({
  attached: input?.attached ?? true,
  nip65_read: input?.nip65_read ?? false,
  dm_relays: input?.dm_relays ?? false,
  extra: input?.extra ?? [],
  fallback: input?.fallback ?? false,
  nip9a: input?.nip9a ?? [],
});

/** `from` value for one category (absent categories use `all`). `dm` takes none. */
export const fromFor = (prefs: Pick<Preferences, "from">, category: Category): FromValue => {
  if (typeof prefs.from === "string") {
    return prefs.from;
  }
  return prefs.from[category] ?? "all";
};

export type PreferenceProblem = { error: "preference" | "too_many" | "relay"; message: string };

/**
 * Checks a preferences/relays input against advertised vocabulary and limits. The legacy `from`
 * value `none` is accepted without being advertised (`dropLegacyOff` turns it into a category
 * left out).
 */
export const checkPreferences = (
  prefs: PreferencesInput | undefined,
  relays: RelaysInput | undefined,
  advertised: AdvertisedPreferences,
  limits: GatewayLimits,
): PreferenceProblem | undefined => {
  const offered = [...advertised.categories, ...(advertised.opt_in_categories ?? [])];
  if (prefs?.categories) {
    for (const c of prefs.categories) {
      if (!offered.includes(c)) {
        return { error: "preference", message: "category not advertised" };
      }
    }
  }
  if (prefs?.from !== undefined) {
    const entries =
      typeof prefs.from === "string" ? [["*", prefs.from]] : Object.entries(prefs.from);
    for (const [cat, v] of entries) {
      if (typeof v !== "string" || (v !== LEGACY_FROM_OFF && !advertised.from.includes(v))) {
        return { error: "preference", message: "from value not advertised" };
      }
      if (cat !== "*" && !offered.includes(cat as string)) {
        return { error: "preference", message: "category not advertised" };
      }
    }
  }
  if (prefs?.mutes) {
    let total = 0;
    for (const [type, list] of Object.entries(prefs.mutes)) {
      if (!advertised.mutes.includes(type)) {
        return { error: "preference", message: "mute type not advertised" };
      }
      total += (list as unknown[]).length;
    }
    if (limits.max_mute_entries !== undefined && total > limits.max_mute_entries) {
      return { error: "too_many", message: "too many mute entries" };
    }
  }
  if (relays?.extra) {
    if (limits.max_extra_relays !== undefined && relays.extra.length > limits.max_extra_relays) {
      return { error: "too_many", message: "too many extra relays" };
    }
    for (const u of relays.extra) {
      try {
        normalizeRelayUrl(u);
      } catch {
        return { error: "relay", message: "relay URL refused" };
      }
    }
  }
  for (const r of relays?.nip9a ?? []) {
    try {
      normalizeRelayUrl(r.url);
    } catch {
      return { error: "relay", message: "relay URL refused" };
    }
  }
  return undefined;
};

/** Source names a relays input requests that the gateway does not offer. */
export const unsupportedSources = (
  input: RelaysInput | undefined,
  meta: Pick<GatewayMetadata, "watches_external" | "accepts_nip9a" | "attached_relays"> & {
    fallback_relays?: string[];
  },
): SourceName[] => {
  const out: SourceName[] = [];
  if (!input) {
    return out;
  }
  if (input.attached === true && meta.attached_relays.length === 0) {
    out.push("attached");
  }
  if (!meta.watches_external) {
    if (input.nip65_read) {
      out.push("nip65_read");
    }
    if (input.dm_relays) {
      out.push("dm_relays");
    }
    if (input.extra && input.extra.length > 0) {
      out.push("extra");
    }
    if (input.fallback) {
      out.push("fallback");
    }
  } else if (input.fallback && (meta.fallback_relays ?? []).length === 0) {
    out.push("fallback");
  }
  if (!meta.accepts_nip9a && input.nip9a && input.nip9a.length > 0) {
    out.push("nip9a");
  }
  return out;
};

/** Strips sources the gateway does not offer ("store only sources the gateway offers"). */
export const offeredRelays = (relays: Relays, unsupported: readonly SourceName[]): Relays => ({
  attached: relays.attached && !unsupported.includes("attached"),
  nip65_read: relays.nip65_read && !unsupported.includes("nip65_read"),
  dm_relays: relays.dm_relays && !unsupported.includes("dm_relays"),
  extra: unsupported.includes("extra") ? [] : relays.extra,
  fallback: relays.fallback && !unsupported.includes("fallback"),
  nip9a: unsupported.includes("nip9a") ? [] : relays.nip9a,
});
