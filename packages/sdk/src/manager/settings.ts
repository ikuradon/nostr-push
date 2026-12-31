/** Conversions between the gateway's settings and the managed ones, and the DM rule. */
import {
  type Category,
  canonicalBase64url,
  dropLegacyOff,
  FROM_VALUES,
  type GatewayMetadata,
  type Settings,
} from "@nostr-push/protocol";
import type { AccountState, ManagerState, StoredDesired } from "./state.ts";
import { fromMapOf, isPublicCategory, managedOf } from "./state.ts";
import type {
  FromMap,
  FromValue,
  GatewayInfo,
  ManagedSettings,
  PublicCategory,
  PushSettings,
} from "./types.ts";

/** A gateway loaded by the manager. */
export interface LoadedGateway {
  origin: string;
  api: string;
  meta: GatewayMetadata;
  info: GatewayInfo;
  /** VAPID key in the canonical (unpadded base64url) form. */
  key: string;
  /**
   * Attached relays whose NIP-11 back-link is confirmed: checked once, when the gateway is
   * first selected.
   */
  attached?: Promise<string[]>;
}

export const gatewayInfo = (origin: string, meta: GatewayMetadata): GatewayInfo => ({
  origin,
  ...(meta.name !== undefined ? { name: meta.name } : {}),
  version: meta.version,
  access: meta.access,
  categories: meta.preferences.categories.filter(isPublicCategory),
  dmOffered: meta.preferences.categories.includes("dm"),
  fromValues: meta.preferences.from.filter((v): v is FromValue =>
    (FROM_VALUES as readonly string[]).includes(v),
  ),
  privateMutes: meta.preferences.private_mutes === true,
  features: meta.features ?? [],
  attachedRelays: [],
});

export const loadedGateway = (origin: string, meta: GatewayMetadata): LoadedGateway => ({
  origin,
  api: meta.api.replace(/\/$/, ""),
  meta,
  info: gatewayInfo(origin, meta),
  key: canonicalBase64url(meta.vapid_public_key),
});

export const pushSettingsOf = (s: Settings): PushSettings => ({
  ...managedOf(s.preferences),
  id: s.id,
  status: s.status,
  expiresAt: s.expires_at,
});

export const appliedOf = (s: Settings): NonNullable<AccountState["applied"]> => ({
  ...pushSettingsOf(s),
  relays: s.relays,
  publicMuteList: s.preferences.public_mute_list !== false,
  lists: Array.isArray(s.lists) ? s.lists : [],
  hasPrivateMutes: s.has_private_mutes === true,
});

/** `applied` as the app sees it: without the relay sources and lists (they stay internal). */
export const publicApplied = (a: NonNullable<AccountState["applied"]>): PushSettings => {
  const {
    relays: _r,
    lists: _l,
    publicMuteList: _m,
    hasPrivateMutes: _p,
    ...rest
  } = structuredClone(a);
  return rest;
};

/** Public categories the gateway advertises, in the order given. */
export const advertisedOnly = (
  categories: readonly PublicCategory[],
  gw: LoadedGateway,
): PublicCategory[] => [...new Set(categories)].filter((c) => gw.info.categories.includes(c));

/** Whether this account's DM consent is for the device gateway `origin`. */
export const consentFor = (a: AccountState | undefined, origin: string): boolean =>
  a?.dmConsent?.gateway === origin;

/** What goes on the wire: categories (with `dm` per the DM rule) and, when set, the sender filter. */
export interface Wire {
  categories: Category[];
  /** Only values the gateway offers; absent: not touched (the gateway's value is kept). */
  from?: FromMap;
}

/**
 * The DM rule (design §5.2): `dm` goes into a create or PATCH only with consent for the device
 * gateway, or when the gateway already holds `dm` for this subscription. Returns what to send
 * and the effective desired settings (`dm` false when it may not be sent). Sender filter values
 * the gateway does not offer are dropped (that category uses `all`).
 */
export const wireOf = (
  desired: ManagedSettings,
  gw: LoadedGateway,
  consent: boolean,
  gatewayHoldsDm: boolean,
): Wire & { desired: ManagedSettings } => {
  const categories: Category[] = advertisedOnly(desired.categories, gw);
  const dm = desired.dm && gw.info.dmOffered && (consent || gatewayHoldsDm);
  if (dm) {
    categories.push("dm");
  }
  let from: FromMap | undefined;
  if (desired.from) {
    from = {};
    for (const [c, v] of Object.entries(desired.from) as [PublicCategory, string][]) {
      // Only advertised categories and values: the gateway refuses others (`400 preference`).
      if (gw.info.categories.includes(c) && gw.info.fromValues.includes(v as FromValue)) {
        from[c] = v as FromValue;
      }
    }
  }
  const out = { categories: advertisedOnly(desired.categories, gw), dm };
  return from ? { categories, from, desired: { ...out, from } } : { categories, desired: out };
};

/** The `preferences` of a create: categories and, when not empty, the sender filter. */
export const createPreferences = (w: Wire): { categories: Category[]; from?: FromMap } =>
  w.from && Object.keys(w.from).length > 0
    ? { categories: w.categories, from: w.from }
    : { categories: w.categories };

/**
 * The PATCH for `wire`: the stored `preferences` are sent back whole with only the categories
 * and (when given) the sender filter changed (a present `preferences` replaces the stored one).
 * `undefined` when nothing changes.
 */
export const preferencesChange = (
  current: Settings,
  wire: Wire,
): { preferences: Settings["preferences"] } | undefined => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // A legacy `none` an older gateway holds is read and sent back as what it meant (the
  // category left out), so turning that category on is a change and `none` is never sent.
  const prefs = dropLegacyOff(current.preferences);
  const from = wire.from;
  if (
    same([...prefs.categories].sort(), [...wire.categories].sort()) &&
    (!from || same(fromMapOf(prefs.from), from))
  ) {
    return undefined;
  }
  return {
    preferences: {
      ...prefs,
      categories: [...wire.categories],
      ...(from ? { from: Object.keys(from).length > 0 ? from : "all" } : {}),
    },
  };
};

/**
 * What to send for an edit of `fields`: those from `desired`, every other one as the gateway
 * holds it now (an edit never rewrites what the user did not touch).
 */
export const mergeFields = (
  current: Settings,
  desired: StoredDesired,
  fields: readonly (keyof ManagedSettings)[],
): ManagedSettings => {
  const now = managedOf(current.preferences);
  return {
    categories:
      fields.includes("categories") && desired.categories
        ? [...desired.categories]
        : now.categories,
    dm: fields.includes("dm") ? desired.dm : now.dm,
    // Not touched: absent, so the gateway's value (whatever its form) is kept.
    ...(fields.includes("from") ? { from: desired.from ?? {} } : {}),
  };
};

/** Whether `origin` cannot be used: live records of another gateway (`api`) exist here. */
export const gatewayInUse = (
  records: readonly { gateway: string; retired: boolean }[],
  api: string,
): boolean => records.some((r) => !r.retired && r.gateway !== api);

/** Accounts other than `account` with live records at `api`. */
export const otherAccountsOf = (
  records: readonly { gateway: string; retired: boolean; to: string }[],
  api: string | undefined,
  account: string | null | undefined,
): string[] =>
  api === undefined
    ? []
    : [
        ...new Set(
          records
            .filter((r) => !r.retired && r.gateway === api && r.to !== account)
            .map((r) => r.to),
        ),
      ].sort();

export const enabledAccounts = (s: ManagerState): string[] =>
  Object.entries(s.accounts)
    .filter(([, a]) => a.enabled)
    .map(([pubkey]) => pubkey);
