/** Public types of the managed API (`@nostr-push/sdk/manager`). */
import type { Category, Nip07Signer, NostrEvent, Settings } from "@nostr-push/protocol";
import type { RecordStore } from "@nostr-push/sw/store";
import type { NostrPushClient } from "../client.ts";
import type { FailOutcome, Outcome } from "../outcome.ts";
import type { subscribeWithKey } from "../push.ts";
import type { Verifier } from "../verifier.ts";
import type { DmConsent } from "./consent.ts";

/** A category other than `dm` (DM is changed only with a consent token). */
export type PublicCategory = Exclude<Category, "dm">;

/** The preferences the manager manages (v1: categories and DM). */
export interface ManagedSettings {
  categories: PublicCategory[];
  dm: boolean;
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
  fromValues: string[];
  /** Attached relays whose NIP-11 back-link was confirmed (always empty until taps land). */
  attachedRelays: string[];
}

export type SignerPresenceState = "silent" | "interactive" | "none" | "unknown";

/** Whether a signer can sign, without ever calling it. */
export interface SignerPresence {
  /** `silent`: signs with no UI at all; `interactive`: may show UI; `none`: no or read-only signer. */
  state(account: string): SignerPresenceState;
  /** Resolves once the signer library finished its start-up (awaited with a bound). */
  whenReady?(): Promise<void>;
  /** Called when `state` may have changed; returns the unsubscribe. */
  onChange?(cb: () => void): () => void;
}

export interface PushState {
  /** `installRequired`: iOS Safari outside the Home Screen. */
  support: "supported" | "unsupported" | "installRequired";
  permission: "default" | "granted" | "denied" | "unsupported";
  /** `undefined`: not told yet (unknown); `null`: signed out. */
  account: string | null | undefined;
  /** Signer presence for the active account. */
  signer: SignerPresenceState;
  /** The device's gateway, once loaded. */
  gateway: GatewayInfo | null;
  /** For the active account: `loading` until the stored state is read and the account known. */
  status: "loading" | "noAccount" | "off" | "on";
  /** The user's choice (persisted). */
  desired: ManagedSettings | null;
  /** Last known on the gateway. */
  applied: PushSettings | null;
  /** `repair`: call `repair()`; `pending`: a change the gateway has not accepted yet; `permission`: notifications blocked. */
  attention: null | "repair" | "pending" | "permission";
  busy: null | "enable" | "disable" | "update" | "repair" | "upkeep" | "refresh";
  /** Last non-ok outcome of this tab (cleared by the next ok). */
  lastOutcome: FailOutcome | null;
  /** Other accounts with live registrations on this device. */
  otherAccounts: string[];
}

export interface EnableInput {
  /** Default: desired, else `defaultCategories`, else every advertised public category. */
  categories?: PublicCategory[];
  /** DM only with a fresh consent token from `createDmConsent()`. */
  dm?: false | DmConsent;
}

/** The low-level context of `withClient`: the active account, its bound signer and a restricted commit. */
export interface LowLevelContext {
  account: string;
  signer: Nip07Signer;
  /**
   * Stores `sub` and/or `applied` for the account, only if it was not disabled since `withClient`
   * started (and is still enabled). Never changes `enabled`, the epoch or the DM consent.
   */
  commit(next: { sub?: string; applied?: PushSettings }): Promise<boolean>;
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
  /** Whether the manager listens to Service Worker messages itself (default true; else forward with `handleMessage`). */
  listen?: { serviceWorkerMessages?: boolean };
  upkeep?: UpkeepOptions;
  /** Bound on one signer call (ms, default 120000) → `signerUnavailable`. */
  signTimeoutMs?: number;
  /** Operation name and a log-safe outcome summary only. */
  log?: (op: string, summary: string) => void;
  platform?: Partial<PlatformSeams>;
}

/** Options of `@nostr-push/sdk/manager/core`'s `createNostrPush`: the verifier is required. */
export type NostrPushCoreOptions = NostrPushOptions & { verifier: Verifier };

export interface NostrPush {
  /** The current snapshot (same as `getSnapshot()`). */
  readonly state: PushState;
  /** Immutable; a new object only when something changed (React `useSyncExternalStore`). */
  getSnapshot(): PushState;
  /** Svelte store contract: calls `listener` at once, returns the unsubscribe. */
  subscribe(listener: (state: PushState) => void): () => void;

  /** Hex pubkey of the logged-in account, or `null` when signed out (registrations are kept). */
  setAccount(pubkey: string | null): Promise<void>;
  /** Load a gateway (the "Load" button); `verifyAccount` checks the signer is the active account. */
  setGateway(url: string, opts?: { verifyAccount?: boolean }): Promise<Outcome<GatewayInfo>>;
  /** Forget a loaded gateway no account uses. */
  clearGateway(): void;

  /** Prompt-free upkeep and listeners; idempotent. */
  start(): Promise<void>;
  /** Forward a Service Worker message (with `listen.serviceWorkerMessages: false`); `true` if it was nostr-push's. */
  handleMessage(data: unknown): Promise<boolean>;
  /** Call from a user gesture. */
  enable(input?: EnableInput): Promise<Outcome<PushSettings>>;
  /** Default: the active account. Bearer only, never the signer. */
  disable(opts?: { account?: string }): Promise<Outcome<{ pendingDeletes: number }>>;
  /** While off: stored locally only (`value` is `null`). */
  setCategories(categories: PublicCategory[]): Promise<Outcome<PushSettings | null>>;
  /** While off: stored locally only (`value` is `null`). */
  setDm(dm: false | DmConsent): Promise<Outcome<PushSettings | null>>;
  /** After the app showed `DM_CONSENT_STATEMENTS` and the user accepted. */
  createDmConsent(): DmConsent;
  /** Bearer `POST /lists`. */
  updateLists(lists: NostrEvent[]): Promise<Outcome>;
  /** Read the gateway's settings; `interactive: false` only with a `silent` signer. */
  refresh(opts?: { interactive?: boolean }): Promise<Outcome<PushSettings>>;
  /** Foreground upkeep with the signer. */
  repair(): Promise<Outcome>;
  sendTest(): Promise<Outcome>;

  /** Wake pushes for an account (`nostr-push:sync`). */
  on(event: "sync", handler: (e: { account: string }) => void): () => void;

  /** Escape hatch: `fn` runs under the lock with the active account's bound client. */
  withClient<T>(
    fn: (client: NostrPushClient, ctx: LowLevelContext) => Promise<T>,
  ): Promise<Outcome<T>>;

  dispose(): void;
}
