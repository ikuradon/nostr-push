/** Conversions between the gateway's settings and the managed ones, and the DM rule. */
import {
  type Category,
  canonicalBase64url,
  type GatewayMetadata,
  type Settings,
} from "@nostr-push/protocol";
import type { AccountState, ManagerState, StoredDesired } from "./state.ts";
import { isPublicCategory, managedOf } from "./state.ts";
import type { GatewayInfo, ManagedSettings, PublicCategory, PushSettings } from "./types.ts";

/** A gateway loaded by the manager. */
export interface LoadedGateway {
  origin: string;
  api: string;
  meta: GatewayMetadata;
  info: GatewayInfo;
  /** VAPID key in the canonical (unpadded base64url) form. */
  key: string;
}

export const gatewayInfo = (origin: string, meta: GatewayMetadata): GatewayInfo => ({
  origin,
  ...(meta.name !== undefined ? { name: meta.name } : {}),
  version: meta.version,
  access: meta.access,
  categories: meta.preferences.categories.filter(isPublicCategory),
  dmOffered: meta.preferences.categories.includes("dm"),
  fromValues: [...meta.preferences.from],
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
  ...managedOf(s.preferences.categories),
  id: s.id,
  status: s.status,
  expiresAt: s.expires_at,
});

export const appliedOf = (s: Settings): NonNullable<AccountState["applied"]> => ({
  ...pushSettingsOf(s),
  relays: s.relays,
});

/** Public categories the gateway advertises, in the order given. */
export const advertisedOnly = (
  categories: readonly PublicCategory[],
  gw: LoadedGateway,
): PublicCategory[] => [...new Set(categories)].filter((c) => gw.info.categories.includes(c));

/** Whether this account's DM consent is for the device gateway `origin`. */
export const consentFor = (a: AccountState | undefined, origin: string): boolean =>
  a?.dmConsent?.gateway === origin;

/**
 * The DM rule (design §5.2): `dm` goes into a create or PATCH only with consent for the device
 * gateway, or when the gateway already holds `dm` for this subscription. Returns the categories
 * to send and the effective desired settings (`dm` false when it may not be sent).
 */
export const wireOf = (
  desired: ManagedSettings,
  gw: LoadedGateway,
  consent: boolean,
  gatewayHoldsDm: boolean,
): { categories: Category[]; desired: ManagedSettings } => {
  const categories: Category[] = advertisedOnly(desired.categories, gw);
  const dm = desired.dm && gw.info.dmOffered && (consent || gatewayHoldsDm);
  if (dm) {
    categories.push("dm");
  }
  return { categories, desired: { categories: advertisedOnly(desired.categories, gw), dm } };
};

/**
 * The PATCH for new categories: the stored `preferences` are sent back whole with only
 * `categories` changed (a present `preferences` replaces the stored one). `undefined` when
 * nothing changes.
 */
export const categoryChange = (
  current: Settings,
  categories: readonly Category[],
): { preferences: Settings["preferences"] } | undefined => {
  const now = [...current.preferences.categories].sort();
  const next = [...categories].sort();
  if (JSON.stringify(now) === JSON.stringify(next)) {
    return undefined;
  }
  return { preferences: { ...current.preferences, categories: [...categories] } };
};

export const sameManaged = (a: ManagedSettings | undefined, b: ManagedSettings): boolean =>
  a !== undefined &&
  a.dm === b.dm &&
  JSON.stringify([...a.categories].sort()) === JSON.stringify([...b.categories].sort());

/**
 * What to send for an edit of `fields`: those from `desired`, every other one as the gateway
 * holds it now (an edit never rewrites what the user did not touch).
 */
export const mergeFields = (
  current: Settings,
  desired: StoredDesired,
  fields: readonly (keyof ManagedSettings)[],
): ManagedSettings => {
  const now = managedOf(current.preferences.categories);
  return {
    categories:
      fields.includes("categories") && desired.categories
        ? [...desired.categories]
        : now.categories,
    dm: fields.includes("dm") ? desired.dm : now.dm,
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
