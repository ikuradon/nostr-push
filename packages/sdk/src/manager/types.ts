/** Public types of the managed API (`@nostr-push/sdk/manager`). */
import type {
  AuthorsBody,
  Category,
  Nip07Signer,
  NostrEvent,
  OptInCategory,
  Relays,
  Settings,
} from "@nostr-push/protocol";
import type { RecordStore } from "@nostr-push/sw/store";
import type { NostrPushClient } from "../client.ts";
import type { FailOutcome, Outcome } from "../outcome.ts";
import type { subscribeWithKey } from "../push.ts";
import type { EventFetcher } from "../relays.ts";
import type { TapTarget } from "../tap.ts";
import type { Verifier } from "../verifier.ts";
import type { WebSocketLike } from "../ws-fetcher.ts";
import type { DmConsent } from "./consent.ts";

/**
 * A category other than `dm` (DM is changed only with a consent token). `quote` and `post` are none:
 * a gateway gives them, and `zap`, only to a site that asks for them (`optIn`).
 */
export type PublicCategory = Exclude<Category, "dm" | "quote" | "post">;

/**
 * A sender filter value: anyone not muted, or only accounts the user follows. A category is
 * turned off by leaving it out of the categories, not with a sender filter.
 */
export type FromValue = "all" | "follows";
/** The sender filter per public category; a category not in it uses `all`. */
export type FromMap = Partial<Record<PublicCategory, FromValue>>;
/** One value for every public category, or one per category (`dm` takes none). */
export type SenderFilter = FromValue | FromMap;

/** The preferences the manager manages: categories, DM and the sender filter. */
export interface ManagedSettings {
  categories: PublicCategory[];
  dm: boolean;
  /** Categories with a sender filter other than `all`; absent: `all` everywhere. */
  from?: FromMap;
}

/** What the gateway holds for the account's subscription, as far as known. */
export interface PushSettings extends ManagedSettings {
  id: string;
  status: Settings["status"];
  expiresAt: number;
}

export interface GatewayInfo {
  origin: string;
  name?: string;
  version: string;
  access: "open" | "closed" | "paid";
  /** Advertised public categories. */
  categories: PublicCategory[];
  /** Whether the gateway offers `dm`. */
  dmOffered: boolean;
  /** Sender filter values the gateway offers and the SDK knows (`all`, `follows`). */
  fromValues: FromValue[];
  /** Whether the gateway takes private mutes (`setPrivateMutes`). */
  privateMutes: boolean;
  /**
   * What else the gateway says it can do (NIP-WP `features`). With `user_auth` it is somebody's own
   * and signs in to their relays as them: say so before the user turns push on there.
   */
  features: string[];
  /**
   * Which of `zap`, `quote` and `post` the gateway offers: the switches to show. Only there with
   * `optIn: optInCategories(...)`.
   */
  optIn?: OptInCategory[];
  /**
   * Attached relays whose NIP-11 back-link was confirmed (`push_gateway` has this origin and the
   * gateway lists the relay). Empty until the check finished; failures mean not confirmed.
   * Always empty with the app's `relays` (no check runs).
   */
  attachedRelays: string[];
}

export type SignerPresenceState = "silent" | "interactive" | "none" | "unknown";

/** Whether a signer can sign, without ever calling it. */
export interface SignerPresence {
  /** `silent`: signs with no UI at all; `interactive`: may show UI; `none`: no or read-only signer. */
  state(account: string): SignerPresenceState;
  /**
   * Resolves once the signer library finished its start-up. Operations that may sign wait for
   * it (at most 10 s) before they start; `enable` does not (`signerNotReady` until then).
   */
  whenReady?(): Promise<void>;
  /** Called when `state` may have changed; returns the unsubscribe. */
  onChange?(cb: () => void): () => void;
}

/** A list the gateway holds: its kind, event id and `created_at`. */
export interface ListRef {
  kind: number;
  id: string;
  createdAt: number;
}

/** One upload of lists (design 259 §5). */
export interface ListUpload {
  /** When it ended (ms, platform clock). */
  at: number;
  /**
   * `ok`: every needed list given is held by the gateway; `partial`: one is too large for the
   * gateway (`detail: "tooLarge"`); otherwise the failure's reason (`retryLater`, `needsRepair`, …).
   */
  outcome: "ok" | "partial" | FailOutcome["reason"];
  detail?: string;
  /** Kinds sent in it. */
  sent: number[];
}

/** The active account's lists at the gateway (`state.lists`). */
export interface ListsState {
  /** Per kind, what the gateway holds for this subscription, as far as known. */
  held: ListRef[];
  /**
   * Kinds the preferences need with nothing held: that filter or those mutes are not in effect
   * (3: `follows`; 10000: public mutes; 10002 / 10050 / 0: relay sources and zaps).
   */
  missing: number[];
  /** The last upload for this subscription (any tab); `null`: none yet. */
  last: ListUpload | null;
  /**
   * The kind 10000 given in this page has private (encrypted) entries the gateway does not
   * apply: private mutes are not on, or the gateway lacks the current list (`stale`).
   */
  encryptedMutes: boolean;
}

/** The active account's private mutes (`state.privateMutes`, design 263 §5.2). */
export interface PrivateMutesState {
  /** Opted in at the device gateway. */
  on: boolean;
  /** The gateway holds a private mute list for this subscription (last read). */
  held: boolean;
  /**
   * On, but the gateway lacks the current list (not sent yet, failed, the gateway's key
   * changed or it had the feature off). `setPrivateMutes` with the list sends it.
   */
  stale: boolean;
  /** Off, but a clear has not reached the gateway yet: it may still apply the old list. */
  clearing: boolean;
}

export interface PushState {
  /** `installRequired`: iOS Safari outside the Home Screen. */
  support: "supported" | "unsupported" | "installRequired";
  permission: "default" | "granted" | "denied" | "unsupported";
  /** `undefined`: not told yet (unknown); `null`: signed out. */
  account: string | null | undefined;
  /**
   * Signer presence for the active account; `pending` until `presence.whenReady()` resolved
   * (or its 10 s bound passed). The wait starts with `start()`, `setGateway` or an operation.
   */
  signer: SignerPresenceState | "pending";
  /** The device's gateway, once loaded. */
  gateway: GatewayInfo | null;
  /**
   * Origin of the gateway this device has live registrations at (of any account), loaded or
   * not: after a failed load, `setGateway(deviceGateway)` retries without asking the user.
   */
  deviceGateway: string | null;
  /** For the active account: `loading` until the stored state is read and the account known. */
  status: "loading" | "noAccount" | "off" | "on";
  /** The user's choice (persisted). */
  desired: ManagedSettings | null;
  /** Last known on the gateway. */
  applied: PushSettings | null;
  /** `repair`: call `repair()`; `pending`: a change the gateway has not accepted yet; `permission`: notifications blocked. */
  attention: null | "repair" | "pending" | "permission";
  /** What runs in this tab; `loadGateway`: `start()` (or a reload) fetches the gateway's metadata. */
  busy: null | "enable" | "disable" | "update" | "repair" | "upkeep" | "refresh" | "loadGateway";
  /**
   * Last non-ok outcome of this tab (cleared by the next ok), with the operation's name `op`
   * as in the `log` line (`loadGateway`: the gateway load of `start()` or a reload).
   */
  lastOutcome: (FailOutcome & { op: string }) | null;
  /** Other accounts with live registrations on this device. */
  otherAccounts: string[];
  /** The active account's lists at the gateway; `null` unless `status` is `on`. */
  lists: ListsState | null;
  /** The active account's private mutes; `null` unless `status` is `on`. */
  privateMutes: PrivateMutesState | null;
}

export interface EnableInput {
  /** Default: desired, else `defaultCategories`, else every advertised public category. */
  categories?: PublicCategory[];
  /** DM only with a fresh consent token from `createDmConsent()`. */
  dm?: false | DmConsent;
  /** Sender filter (values the gateway does not offer are dropped). Default: the stored choice. */
  from?: SenderFilter;
}

/** The low-level context of `withClient`: the active account, its bound signer and a restricted commit. */
export interface LowLevelContext {
  account: string;
  signer: Nip07Signer;
  /**
   * Stores `sub` and/or `applied` for the account, only if it was not disabled since `withClient`
   * started (and is still enabled). Never changes `enabled`, the epoch or the DM consent.
   * To keep the relay sources current (tapped events are approved from them), add the `relays`
   * of the gateway's `Settings` to `applied`: `{ ...applied, relays: settings.relays }`. Without
   * `relays` the stored ones are kept for the same subscription.
   */
  commit(next: { sub?: string; applied?: PushSettings & { relays?: Relays } }): Promise<boolean>;
}

/** The push manager of the Service Worker registration (as `subscribeWithKey` takes it). */
export type PushManagerLike = Parameters<typeof subscribeWithKey>[0];

export interface MessageEventLike {
  data: unknown;
}

export interface ServiceWorkerContainerLike {
  readonly ready: Promise<{ pushManager: PushManagerLike }>;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  /** Starts delivering messages queued before a listener was added. */
  startMessages?(): void;
}

export interface NotificationLike {
  readonly permission: "default" | "granted" | "denied";
  requestPermission(): Promise<"default" | "granted" | "denied">;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface DocumentLike extends EventTargetLike {
  readonly visibilityState: string;
}

export interface PermissionsLike {
  query(descriptor: { name: "notifications" }): Promise<EventTargetLike>;
}

export interface LocksLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface BroadcastChannelLike {
  postMessage(data: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  close(): void;
}

/** Browser APIs the manager uses; every default reads the global lazily (SSR-safe). */
export interface PlatformSeams {
  /** Whether Web Push can work here. */
  support: () => PushState["support"];
  /** `navigator.serviceWorker` (`ready` and `message` events). */
  serviceWorker: ServiceWorkerContainerLike | undefined;
  /** `Notification` (permission and the prompt). */
  notification: NotificationLike | undefined;
  /** `navigator.permissions` (change events of the notification permission). */
  permissions: PermissionsLike | undefined;
  /** `navigator.locks`; without it an in-page lock is used. */
  locks: LocksLike | undefined;
  /** `(name) => new BroadcastChannel(name)`; without it other tabs are re-read on focus. */
  broadcastChannel: ((name: string) => BroadcastChannelLike) | undefined;
  /** `document` (`visibilitychange`). */
  document: DocumentLike | undefined;
  /** `window` (`online`, `focus`). */
  window: EventTargetLike | undefined;
  /** `location` (the cold-tap fragment). */
  location: { readonly href: string } | undefined;
  /** `history` (the default `clearTapFragment`). */
  history:
    | { readonly state: unknown; replaceState(data: unknown, unused: string, url: string): void }
    | undefined;
  /** Opens a socket for the built-in fetcher (default: the global `WebSocket`). */
  webSocket: ((url: string) => WebSocketLike) | undefined;
  fetch: typeof fetch;
  /** Clock in milliseconds. */
  now: () => number;
}

export interface UpkeepOptions {
  /** Run upkeep when the page becomes visible or goes online (default true). */
  onVisible?: boolean;
  /** Minimum time between visibility/online upkeeps (ms, default 1 h). */
  minIntervalMs?: number;
  /** `whenSignerReady`: repair without a click, only while the signer is `silent` (default `never`). */
  autoRepair?: "never" | "whenSignerReady";
}

/**
 * Relays the user approved for reading tapped events: the only relays a tapped event is
 * fetched from and accepted from. A function may wait for the app's settings (bounded by
 * `tapTimeouts.relays`); `signal` aborts when that bound passes or the manager is disposed.
 */
export type RelaySource =
  | readonly string[]
  | ((
      account: string,
      opts: { signal: AbortSignal },
    ) => readonly string[] | Promise<readonly string[]>);

/**
 * A notification click (design §7). Only `verified` and `target` come from a checked event;
 * `category` is what the Service Worker stored from the push payload and is UNVERIFIED unless
 * `verified` is set. The SDK never navigates: the app maps the click to a route.
 */
export interface NotificationClick {
  /** `cold`: the app was opened by the click; `warm`: an open window got it. */
  source: "cold" | "warm";
  /** The notified account (routing `to`), `null` when unknown. */
  account: string | null;
  /** Whether `account` is the active account when the click is delivered. */
  forActiveAccount: boolean;
  type: "event" | "test" | "wake" | "activation" | "expiring" | "generic";
  /** As stored by the Service Worker: unverified unless `verified` is set. */
  category?: string;
  /** The fetched event, after the SDK's checks and `checkTappedEvent`, and its relay. */
  verified?: { event: NostrEvent; relay: string };
  /** Reply/mention: the event itself; reaction/repost/zap: the last `e` tag. */
  target?: TapTarget;
  /**
   * Why an event click has no `verified` event. On `noRelays`, `notFound` and `invalid` the
   * SDK also emits `sync` for the account.
   */
  failure?: "otherAccount" | "noRelays" | "notFound" | "invalid" | "expired" | "noRecord";
}

export interface TapTimeouts {
  /**
   * Wait for the active account to be the notified one (ms, default 10000). While another known
   * account is active the wait ends after 1 s (`otherAccount`) unless the account changes; while
   * signed out (`null`) it lasts the whole time: pass less if `null` is final in your app, but
   * more than your login restore takes (the bound also covers the time the account is still
   * `undefined`).
   */
  account?: number;
  /** Wait for the approved relays (ms, default 8000). */
  relays?: number;
  /** Fetch and verify the event (ms, default 8000). */
  fetch?: number;
}

export interface NostrPushOptions {
  /**
   * Signature check for every event the manager relies on (NIP-98 events of the bound signer,
   * fetched events). `@nostr-push/sdk/manager` defaults to the built-in verifier;
   * `@nostr-push/sdk/manager/core` requires one (and ships no curve code).
   */
  verifier?: Verifier;
  /** Gateway URL or origin; may also be set later with `setGateway`. Loaded by `start()`. */
  gateway?: string;
  /** NIP-07-shaped signer, or one per account; called only in interactive operations. Default `window.nostr`. */
  signer?: Nip07Signer | ((account: string) => Nip07Signer | undefined);
  /** Signer presence (never calls the signer). Default: always `unknown`, never silent. */
  presence?: SignerPresence;
  /** Shared with the Service Worker; MUST implement `updateValue`. Default: `IndexedDbRecordStore`. */
  store?: RecordStore;
  /** Public categories preselected on the first enable (filtered to the advertised ones). */
  defaultCategories?: PublicCategory[];
  /**
   * Relays approved for tapped events. When given it is authoritative, even when it yields `[]`
   * (the gateway's attached relays are then never checked or used).
   * Default: the account's NIP-65 read relays, its `extra` relays at the gateway and, when its
   * `attached` source is on, the gateway's confirmed attached relays.
   */
  relays?: RelaySource;
  /** How events are fetched (default: the built-in WebSocket fetcher, no NIP-42 AUTH). */
  fetcher?: EventFetcher;
  /** Removes the cold-tap fragment (`url`: the current URL without it). Default: `history.replaceState`. */
  clearTapFragment?: (url: URL) => void | Promise<void>;
  /**
   * Who handles Service Worker messages and the cold-tap fragment: the manager (default) or
   * the app, through `handleMessage` / `handleColdTap` (lazy loading, routers).
   */
  listen?: { serviceWorkerMessages?: boolean; coldTap?: boolean };
  tapTimeouts?: TapTimeouts;
  upkeep?: UpkeepOptions;
  /**
   * Bound on one signer call (ms, default 120000) → `signerUnavailable`. Also bounds the
   * verifier on a signed NIP-98 event (`signerUnavailable`, detail `verifierTimeout`).
   */
  signTimeoutMs?: number;
  /**
   * Operation name and a log-safe outcome summary only; also one line per notification click
   * (`"tap"`, `"warm event target"`: source, type, failure or `target` / `none`).
   */
  log?: (op: string, summary: string) => void;
  platform?: Partial<PlatformSeams>;
}

/**
 * Relays the gateway reads for the user although they do not know it. Each is sent only to a
 * gateway that offers it; one that is absent stays as the gateway holds it, `false` turns it off.
 */
export interface RelaySources {
  /**
   * The relays the user reads (their `kind:10002`: pass it to `updateLists`). The gateway then
   * asks these relays for events that name the user, so they learn that it watches the user.
   */
  nip65Read?: boolean;
  /** The public relays the operator chose (`fallback_relays` in the gateway's metadata). */
  fallback?: boolean;
  /**
   * The relays the user gets messages at (their `kind:10050`: pass it to `updateLists`), for as
   * long as `dm` is on. Few relays show messages without a sign-in, so this is for a gateway of
   * one's own, whose `features` have `user_auth`. Tell its user first: "This server signs in to
   * your relays as you."
   */
  dmRelays?: boolean;
}

/** What a user has turned on of the categories a gateway gives only to a site that names them. */
export interface OptInChoice {
  /** One the gateway does not offer is not sent (`state.gateway.optIn` has those it does). */
  categories: readonly OptInCategory[];
  /** Whose zaps ring. Default `all`. (`quote` has the sender filter of `mention`, `post` has none.) */
  zapFrom?: FromValue;
  /** For `post`: the people, and whether their answers and reposts ring as well. */
  authors?: AuthorsBody;
}

/** The choice of `account`, kept by the app. `undefined`: not known now, everything stays as it is. */
export type OptInSource = (
  account: string,
) => OptInChoice | undefined | Promise<OptInChoice | undefined>;

/** What `optInCategories` returns. */
export interface OptInCategories {
  /** For `createNostrPush` only. */
  attach(manager: unknown, log: NostrPushOptions["log"]): void;
}

/** Options of `@nostr-push/sdk/manager/core`'s `createNostrPush`: the verifier is required. */
export type NostrPushCoreOptions = NostrPushOptions & {
  verifier: Verifier;
  /** Relay sources to turn on, for a gateway with `watches_external`. Default: none is touched. */
  relaySources?: RelaySources;
  /** `optInCategories(...)`: `zap`, `quote` and `post`. Default: none is touched, or even known. */
  optIn?: OptInCategories;
};

export interface NostrPush {
  /** The current snapshot (same as `getSnapshot()`). */
  readonly state: PushState;
  /** Immutable; a new object only when something changed (React `useSyncExternalStore`). */
  getSnapshot(): PushState;
  /** Svelte store contract: calls `listener` at once, returns the unsubscribe. */
  subscribe(listener: (state: PushState) => void): () => void;

  /**
   * Lowercase hex pubkey of the logged-in account (anything else throws `TypeError`), `null`
   * when signed out (registrations are kept), `undefined` when not known (yet, or again): the
   * state is `loading` and taps wait for their account, as before the first call.
   */
  setAccount(pubkey?: string | null): Promise<void>;
  /**
   * Load a gateway (the "Load" button); `verifyAccount` checks the signer is the active account.
   * The gateway becomes `state.gateway` only when the whole call succeeds.
   */
  setGateway(url: string, opts?: { verifyAccount?: boolean }): Promise<Outcome<GatewayInfo>>;
  /** Forget a loaded gateway no account uses. */
  clearGateway(): void;

  /** Prompt-free upkeep and listeners; idempotent. */
  start(): Promise<void>;
  /**
   * Forward a Service Worker message (with `listen.serviceWorkerMessages: false`); `true` if it
   * was nostr-push's. Call after `start()` was called (it need not have resolved: a click waits
   * for the gateway load it began): before it no gateway is loaded, and a click's default relay
   * sources have no lookup relays (`noRelays`).
   */
  handleMessage(data: unknown): Promise<boolean>;
  /**
   * Handles the cold-tap fragment of `location` now (with `listen.coldTap: false`, once the
   * router is ready): the fragment is removed first, then the stored tap is taken. `true` if
   * there was a tap; its click is delivered to `onNotificationClick` handlers. Call after
   * `start()` (see `handleMessage`).
   */
  handleColdTap(): Promise<boolean>;
  /** Call from a user gesture. */
  enable(input?: EnableInput): Promise<Outcome<PushSettings>>;
  /** Default: the active account. Bearer only, never the signer. */
  disable(opts?: { account?: string }): Promise<Outcome<{ pendingDeletes: number }>>;
  /** While off: stored locally only (`value` is `null`). */
  setCategories(categories: PublicCategory[]): Promise<Outcome<PushSettings | null>>;
  /**
   * The sender filter; a value not in `gateway.fromValues` is `refused` (`notOffered`). While
   * off: stored locally only (`value` is `null`).
   */
  setFrom(from: SenderFilter): Promise<Outcome<PushSettings | null>>;
  /** While off: stored locally only (`value` is `null`). */
  setDm(dm: false | DmConsent): Promise<Outcome<PushSettings | null>>;
  /** After the app showed `DM_CONSENT_STATEMENTS` and the user accepted. */
  createDmConsent(): DmConsent;
  /**
   * Gives the SDK signed lists of one account (kinds 3, 10000, 10002, 10050, 0), e.g. every
   * list event the app's relay subscription delivers and every list it publishes. Rejects with
   * `TypeError` (nothing kept or sent) for a bad shape, id or signature, another kind, or mixed
   * authors. The newest per kind is kept in memory for this page; the kinds the gateway uses
   * and lacks are sent now with bearer `POST /lists` (never the signer) to that account's
   * registration, also another account's on this device, and again after a create or an edit
   * that needs them. `value: null`: nothing had to be sent. Sets no `busy` and no `lastOutcome`.
   */
  updateLists(lists: NostrEvent[]): Promise<Outcome<ListUpload | null>>;
  /**
   * Private mutes of the active account at the device gateway (design 263): `tags` is the
   * decrypted content of the user's kind 10000; only valid `p` tags are sent, encrypted to the
   * gateway with the signer's `nip44.encrypt`. `ack` turns the feature on (after the app showed
   * `PRIVATE_MUTES_STATEMENTS` and the user agreed); without it the list is only updated when on
   * already (else `refused` / `notOptedIn`). The same list again sends nothing. `null` turns it
   * off and clears it at the gateway. While off (push), stored and sent by `enable`.
   */
  setPrivateMutes(
    tags: string[][] | null,
    ack?: { operatorReads: true },
  ): Promise<Outcome<PushSettings | null>>;
  /** Read the gateway's settings; `interactive: false` only with a `silent` signer. */
  refresh(opts?: { interactive?: boolean }): Promise<Outcome<PushSettings>>;
  /** Foreground upkeep with the signer. */
  repair(): Promise<Outcome>;
  sendTest(): Promise<Outcome>;

  /**
   * Notification clicks, after the SDK's checks. Clicks that resolve while no handler exists
   * are kept (at most 32) and delivered once, to the first handler. Returns the unsubscribe.
   */
  onNotificationClick(handler: (click: NotificationClick) => void | Promise<void>): () => void;
  /** Sync notifications for an account: wake pushes and failed tap checks. */
  on(event: "sync", handler: (e: { account: string }) => void): () => void;

  /**
   * Escape hatch: `fn` runs under the lock with the active account's bound client. Once the
   * account changes, every request of that client is refused (`accountMismatch`), bearer ones
   * (`suppress`, `updateLists`, `test`, ...) included.
   */
  withClient<T>(
    fn: (client: NostrPushClient, ctx: LowLevelContext) => Promise<T>,
  ): Promise<Outcome<T>>;

  dispose(): void;
}
