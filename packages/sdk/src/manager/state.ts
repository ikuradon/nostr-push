/**
 * The manager's persisted state: one value in the `RecordStore` shared with the Service
 * Worker, so every read-modify-write is one `updateValue` transaction (design §5.2).
 */
import {
  CATEGORIES,
  canonicalBase64url,
  FROM_VALUES,
  type Relays,
  type StoredListRef,
} from "@nostr-push/protocol";
import {
  type RecordStore,
  type RoutingRecord,
  SELECTED_KEY,
  type SelectedGateway,
} from "@nostr-push/sw/store";
import type {
  FromMap,
  ListUpload,
  ManagedSettings,
  PublicCategory,
  PushSettings,
} from "./types.ts";

export const STATE_KEY = "manager\nstate";

export interface DeviceState {
  /** Gateway origin (identity). */
  gateway?: string;
  /** Gateway `api` base URL (routing records are keyed by it). */
  api?: string;
  vapidPublicKey?: string;
  endpoint?: string;
}

export type PendingKind = "edit" | "followUp";

/**
 * Private mutes of an account (design 263 §5.2). Never the list itself: a salted digest of the
 * wanted list (`null`: empty), what the gateway confirmed (`sent`) and a clear not yet confirmed.
 */
export interface PrivateMutesRecord {
  /** The gateway origin the user opted in for; absent: off. */
  gateway?: string;
  salt: string;
  digest: string | null;
  /** The subscription, gateway pubkey and digest the gateway last accepted. */
  sent?: { sub: string; pubkey: string; digest: string | null };
  /** A subscription whose clear (PATCH `null`) is not confirmed yet. */
  clearing?: string;
}

/**
 * The user's choice as stored: `categories` is absent until the user (or an enable) chose
 * them, so an edit of `dm` alone never invents a category list.
 */
export interface StoredDesired {
  categories?: PublicCategory[];
  dm: boolean;
  /** Absent until the user chose a sender filter. */
  from?: FromMap;
}

export interface AccountState {
  enabled: boolean;
  /** Bumped by every disable of this account. */
  epoch: number;
  sub?: string;
  desired?: StoredDesired;
  /**
   * Last known at the gateway; `lists` (what it holds) and `publicMuteList` come with every
   * `Settings` read and belong to `applied.id`.
   */
  applied?: PushSettings & {
    relays?: Relays;
    publicMuteList?: boolean;
    lists?: StoredListRef[];
    hasPrivateMutes?: boolean;
  };
  /**
   * The last list upload attempt for the subscription `sub`, and what the gateway holds after it
   * while `applied` belongs to another subscription (`held`; a Settings read replaces it).
   */
  lists?: { sub: string; last: ListUpload; held?: StoredListRef[] };
  pending?: { kind: PendingKind; fields: (keyof ManagedSettings)[] };
  /** The device gateway the user consented to DM notifications for. */
  dmConsent?: { gateway: string };
  privateMutes?: PrivateMutesRecord;
  attention?: "repair" | "pending" | "permission";
  updatedAt: number;
}

export interface ManagerState {
  device: DeviceState;
  accounts: Record<string, AccountState>;
}

export const emptyState = (): ManagerState => ({ device: {}, accounts: {} });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Every category but `dm`, in the protocol's order (DM changes only with a consent token). */
export const PUBLIC_CATEGORIES: readonly PublicCategory[] = Object.freeze(
  CATEGORIES.filter((c): c is PublicCategory => c !== "dm"),
);
/** Whether `c` is a category `setCategories` / `enable` accept (any but `dm`). */
export const isPublicCategory = (c: unknown): c is PublicCategory =>
  (PUBLIC_CATEGORIES as readonly unknown[]).includes(c);

/** The value a sender filter (one value or a map) gives category `c`. */
const valueFor = (v: unknown, c: PublicCategory): unknown =>
  typeof v === "string" ? v : isObject(v) ? v[c] : undefined;

/**
 * A sender filter as the gateway or the store holds it, as the managed per-category map (`all`
 * and anything unknown omitted; a single value applies to every public category).
 */
export const fromMapOf = (v: unknown): FromMap => {
  const map: FromMap = {};
  for (const c of PUBLIC_CATEGORIES) {
    if (valueFor(v, c) === "follows") {
      map[c] = "follows";
    }
  }
  return map;
};

/**
 * Public categories a legacy `none` names in a sender filter: "category off" from before NIP-WP
 * dropped the value, read as the category left out (an older gateway or SDK may hold it).
 */
const legacyOff = (v: unknown): PublicCategory[] =>
  PUBLIC_CATEGORIES.filter((c) => valueFor(v, c) === "none");

/** `from` checked as an app gives it (`SenderFilter`); anything else throws `TypeError`. */
export const checkFrom = (from: unknown): FromMap => {
  const values = typeof from === "string" ? [from] : isObject(from) ? Object.values(from) : [0];
  if (
    values.some((v) => !(FROM_VALUES as readonly unknown[]).includes(v)) ||
    (isObject(from) && !Object.keys(from).every(isPublicCategory))
  ) {
    throw new TypeError("from takes all or follows, per public category");
  }
  return fromMapOf(from);
};

/** `{ from }` when the map is not empty (absent means `all`). */
export const withFrom = (from: FromMap | undefined): { from?: FromMap } =>
  from && Object.keys(from).length > 0 ? { from } : {};

const settings = (v: unknown): ManagedSettings | undefined =>
  isObject(v) && Array.isArray(v.categories)
    ? { ...managedOf({ categories: v.categories, from: v.from }), dm: v.dm === true }
    : undefined;

const account = (v: unknown): AccountState | undefined => {
  if (!isObject(v)) {
    return undefined;
  }
  const epoch = typeof v.epoch === "number" && Number.isInteger(v.epoch) ? v.epoch : 0;
  const a: AccountState = {
    enabled: v.enabled === true,
    epoch,
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
  };
  const sub = str(v.sub);
  if (sub) {
    a.sub = sub;
  }
  const off = isObject(v.desired) ? legacyOff(v.desired.from) : [];
  if (isObject(v.desired)) {
    const d = v.desired;
    a.desired = {
      ...(Array.isArray(d.categories) ? { categories: d.categories.filter(isPublicCategory) } : {}),
      dm: d.dm === true,
      ...(isObject(d.from) ? { from: fromMapOf(d.from) } : {}),
    };
  }
  const applied = settings(v.applied);
  if (applied && isObject(v.applied) && str(v.applied.id)) {
    const ap = v.applied;
    a.applied = {
      ...applied,
      id: ap.id as string,
      status: (str(ap.status) ?? "active") as PushSettings["status"],
      expiresAt: typeof ap.expiresAt === "number" ? ap.expiresAt : 0,
      ...(isObject(ap.relays) ? { relays: ap.relays as unknown as Relays } : {}),
      ...(typeof ap.publicMuteList === "boolean" ? { publicMuteList: ap.publicMuteList } : {}),
      ...(typeof ap.hasPrivateMutes === "boolean" ? { hasPrivateMutes: ap.hasPrivateMutes } : {}),
      ...(Array.isArray(ap.lists)
        ? { lists: ap.lists.filter((r) => isObject(r) && str(r.id)) as StoredListRef[] }
        : {}),
    };
  }
  if (isObject(v.pending) && (v.pending.kind === "edit" || v.pending.kind === "followUp")) {
    const fields = Array.isArray(v.pending.fields)
      ? v.pending.fields.filter(
          (f): f is keyof ManagedSettings => f === "categories" || f === "dm" || f === "from",
        )
      : [];
    a.pending = { kind: v.pending.kind, fields };
  }
  // A stored legacy `none` keeps its meaning: those categories leave the wanted ones (taken
  // from what the gateway holds, or every public one, when the user never chose them), and an
  // edit not yet accepted sends the categories too.
  if (a.desired && off.length > 0) {
    a.desired.categories = (
      a.desired.categories ??
      a.applied?.categories ??
      PUBLIC_CATEGORIES
    ).filter((c) => !off.includes(c));
    if (a.pending?.fields.includes("from") && !a.pending.fields.includes("categories")) {
      a.pending.fields.push("categories");
    }
  }
  // Written only by the manager; shown as stored (a copy).
  if (isObject(v.lists) && str(v.lists.sub) && isObject(v.lists.last)) {
    a.lists = structuredClone(v.lists) as NonNullable<AccountState["lists"]>;
  }
  // Written only by the manager; shown as stored (a copy).
  if (isObject(v.privateMutes) && str(v.privateMutes.salt)) {
    a.privateMutes = structuredClone(v.privateMutes) as unknown as PrivateMutesRecord;
  }
  if (isObject(v.dmConsent) && str(v.dmConsent.gateway)) {
    a.dmConsent = { gateway: v.dmConsent.gateway as string };
  }
  if (v.attention === "repair" || v.attention === "pending" || v.attention === "permission") {
    a.attention = v.attention;
  }
  return a;
};

/** The stored value as a state; anything malformed is dropped (never throws). */
export const normalize = (v: unknown): ManagerState => {
  const s = emptyState();
  if (!isObject(v)) {
    return s;
  }
  if (isObject(v.device)) {
    for (const k of ["gateway", "api", "vapidPublicKey", "endpoint"] as const) {
      const value = str(v.device[k]);
      if (value) {
        s.device[k] = value;
      }
    }
  }
  if (isObject(v.accounts)) {
    for (const [pubkey, raw] of Object.entries(v.accounts)) {
      const a = account(raw);
      if (a) {
        s.accounts[pubkey] = a;
      }
    }
  }
  return s;
};

export const epochOf = (s: ManagerState, pubkey: string): number => s.accounts[pubkey]?.epoch ?? 0;

/**
 * How a commit is checked (design §5.2): `enable` and `offEdit` check the epoch only
 * (`enable` sets `enabled`), every other commit also needs the account to be enabled.
 */
export type CommitMode = "enable" | "offEdit" | "enabled";

/**
 * The next state when `pubkey` still has `epoch` (and is enabled, for `"enabled"`), else
 * `undefined` (nothing written).
 */
export const casAccount = (
  s: ManagerState,
  pubkey: string,
  epoch: number,
  mode: CommitMode,
  now: number,
  patch: (a: AccountState) => AccountState,
  device?: (d: DeviceState) => DeviceState,
): ManagerState | undefined => {
  const cur = s.accounts[pubkey] ?? { enabled: false, epoch: 0, updatedAt: 0 };
  if (cur.epoch !== epoch || (mode === "enabled" && !cur.enabled)) {
    return undefined;
  }
  const next = { ...patch({ ...cur }), epoch, updatedAt: now };
  if (mode === "enable") {
    next.enabled = true;
  }
  return {
    device: device ? device({ ...s.device }) : s.device,
    accounts: { ...s.accounts, [pubkey]: next },
  };
};

/** Live (non-retired) records at `api`. */
export const liveRecords = (records: RoutingRecord[], api: string | undefined): RoutingRecord[] =>
  api === undefined ? [] : records.filter((r) => r.gateway === api && !r.retired);

/** The account's live record: `sub` if it is live, else its newest live record. */
export const liveRecordOf = (
  records: RoutingRecord[],
  api: string | undefined,
  pubkey: string,
  sub: string | undefined,
): RoutingRecord | undefined => {
  const mine = liveRecords(records, api)
    .filter((r) => r.to === pubkey)
    .sort((a, b) => b.createdAt - a.createdAt);
  return mine.find((r) => r.sub === sub) ?? mine[0];
};

const keyOf = (r: RoutingRecord): string | undefined =>
  r.vapidPublicKey === undefined ? undefined : canonicalBase64url(r.vapidPublicKey);

/** The record must move to `endpoint` (or to the current `key`). */
export const needsMove = (r: RoutingRecord, endpoint: string, key: string): boolean =>
  !r.endpointNeedsUpdate &&
  (r.endpoint !== endpoint || (keyOf(r) !== undefined && keyOf(r) !== key));

/** Whether the record was made with a VAPID key other than `key`. */
export const otherKey = (r: RoutingRecord, key: string): boolean =>
  keyOf(r) !== undefined && keyOf(r) !== key;

/** Gateway preferences in the managed form (a legacy `none` reads as the category off). */
export const managedOf = (prefs: {
  categories: readonly unknown[];
  from?: unknown;
}): ManagedSettings => {
  const off = legacyOff(prefs.from);
  return {
    categories: prefs.categories.filter(
      (c): c is PublicCategory => isPublicCategory(c) && !off.includes(c),
    ),
    dm: prefs.categories.includes("dm"),
    ...withFrom(fromMapOf(prefs.from)),
  };
};

/**
 * Bootstrap (design §4): with no manager state yet, the device gateway is the stored selected
 * gateway, and every account with a live routing record there is enabled with that record.
 * Written only if the key is still absent; returns what is stored.
 */
export const loadOrBootstrap = async (store: RecordStore, now: number): Promise<ManagerState> => {
  const stored = await store.getValue<unknown>(STATE_KEY);
  if (stored !== undefined) {
    return normalize(stored);
  }
  const selected = await store.getValue<SelectedGateway>(SELECTED_KEY);
  const derived = emptyState();
  if (selected?.api && selected.origin) {
    derived.device = {
      gateway: selected.origin,
      api: selected.api,
      ...(selected.vapidPublicKey ? { vapidPublicKey: selected.vapidPublicKey } : {}),
    };
    const records = await store.listRecords();
    for (const r of liveRecords(records, selected.api)) {
      const best = liveRecordOf(records, selected.api, r.to, undefined);
      if (!best || derived.accounts[r.to]) {
        continue;
      }
      // The record's last known preferences; the gateway's are adopted on the next refresh.
      const known = best.preferences && managedOf(best.preferences);
      derived.accounts[r.to] = {
        enabled: true,
        epoch: 0,
        sub: best.sub,
        // DM is never taken over as consented: with DM on the record, `desired.dm` is false
        // and pending against `applied.dm` true, until the user agrees again (`setDm` with a
        // token) or the next edit or `repair()` turns DM off.
        ...(known && {
          desired: { ...known, dm: false },
          ...(known.dm && {
            applied: { ...known, id: best.sub, status: "active", expiresAt: best.expiresAt ?? 0 },
            pending: { kind: "edit", fields: ["dm"] },
          }),
        }),
        updatedAt: now,
      };
      if (best.endpoint && !derived.device.endpoint) {
        derived.device.endpoint = best.endpoint;
      }
    }
  }
  const update = store.updateValue?.bind(store);
  if (!update) {
    return derived;
  }
  const res = await update<ManagerState>(STATE_KEY, (cur) =>
    cur === undefined ? derived : undefined,
  );
  return normalize(res.value);
};
