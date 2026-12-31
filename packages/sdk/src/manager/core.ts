/** The manager: state, persistence, account, gateway, listeners (design §3–§5). */
import {
  type GatewayMetadata,
  gatewayOrigin,
  isLowerHex,
  type Nip07Signer,
  type NostrEvent,
  WELL_KNOWN_PATH,
} from "@nostr-push/protocol";
import {
  isNostrPushMessage,
  MESSAGE_CLICK,
  MESSAGE_ENDPOINT_CHANGED,
  MESSAGE_SYNC,
} from "@nostr-push/sw/messages";
import { IndexedDbRecordStore, type RecordStore, type RoutingRecord } from "@nostr-push/sw/store";
import { bindSignerWith, neverSigner } from "../binding.ts";
import { NostrPushClient } from "../client.ts";
import { SignerMismatchError } from "../errors.ts";
import {
  classifyError,
  type FailOutcome,
  fail,
  notAGateway,
  type Outcome,
  ok,
  safeSummary,
} from "../outcome.ts";
import { confirmAttachedRelays, type EventFetcher, nip11Fetch } from "../relays.ts";
import { windowNostrSigner } from "../signer.ts";
import { checkTappedEventWith, tapTarget } from "../tap.ts";
import type { Verifier } from "../verifier.ts";
import { builtinFetcher, type WebSocketLike } from "../ws-fetcher.ts";
import { type DmConsent, makeConsent } from "./consent.ts";
import type { Ctx } from "./context.ts";
import * as life from "./lifecycle.ts";
import { checkLists, type Kept, keep as keepLists, listsState, sendKept } from "./lists.ts";
import { withLock } from "./lock.ts";
import { resolvePlatform, withTimeout } from "./platform.ts";
import * as pm from "./private-mutes.ts";
import {
  advertisedOnly,
  gatewayInUse,
  type LoadedGateway,
  loadedGateway,
  otherAccountsOf,
  publicApplied,
} from "./settings.ts";
import {
  type AccountState,
  type CommitMode,
  casAccount,
  checkFrom,
  type DeviceState,
  emptyState,
  epochOf,
  isPublicCategory,
  liveRecords,
  loadOrBootstrap,
  type ManagerState,
  normalize,
  STATE_KEY,
  withFrom,
} from "./state.ts";
import { coldTap, runTap, type TapCtx } from "./taps.ts";
import type {
  EnableInput,
  EventTargetLike,
  GatewayInfo,
  ListUpload,
  LowLevelContext,
  ManagedSettings,
  NostrPush,
  NostrPushCoreOptions,
  NostrPushOptions,
  NotificationClick,
  PlatformSeams,
  PublicCategory,
  PushManagerLike,
  PushSettings,
  PushState,
  RelaySource,
  SenderFilter,
  SignerPresence,
  SignerPresenceState,
  UpkeepOptions,
} from "./types.ts";
import * as keep from "./upkeep.ts";

const SW_READY_TIMEOUT_MS = 10_000;
const PRESENCE_READY_TIMEOUT_MS = 10_000;
const CHANNEL = "nostr-push";
/** Clicks kept until the first handler (oldest dropped first). */
const MAX_CLICKS = 32;
const NIP11_TIMEOUT_MS = 5_000;
/** A tap for one account while another known one is active ends after this (ms). */
const OTHER_ACCOUNT_GRACE_MS = 1_000;

const UNKNOWN_PRESENCE: SignerPresence = { state: () => "unknown" };

const checkCategories = (categories: unknown): PublicCategory[] => {
  if (!Array.isArray(categories)) {
    throw new TypeError("categories must be an array");
  }
  for (const c of categories) {
    if (!isPublicCategory(c)) {
      throw new TypeError(
        c === "dm"
          ? 'categories must not contain "dm": use setDm or enable({ dm }) with a consent token'
          : `unknown category ${String(c)}`,
      );
    }
  }
  return categories as PublicCategory[];
};

const checkPubkey = (pubkey: unknown): string => {
  if (!isLowerHex(pubkey, 32)) {
    throw new TypeError("account must be a lowercase hex pubkey");
  }
  return pubkey;
};

/** `lastOutcome` by identity (its `cause` may not serialise), the rest by value. */
const sameState = (
  { lastOutcome: x, ...a }: PushState,
  { lastOutcome: y, ...b }: PushState,
): boolean => x === y && JSON.stringify(a) === JSON.stringify(b);

type Busy = NonNullable<PushState["busy"]>;

const freezeAll = (v: unknown): void => {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) {
      freezeAll(x);
    }
  }
};

/** The snapshot is immutable all the way down (its arrays are copies, never internal state). */
const frozen = (s: PushState): PushState => {
  const { lastOutcome, ...rest } = s;
  freezeAll(rest);
  return Object.freeze({ ...rest, lastOutcome });
};

const positive = (v: unknown, fallback: number, name: string): number => {
  const n = v ?? fallback;
  if (!(typeof n === "number" && n > 0)) {
    throw new TypeError(`${name} must be a positive number`);
  }
  return n;
};

export class Manager implements NostrPush, Ctx, TapCtx {
  readonly platform: PlatformSeams;
  /** Checks every signature the manager relies on (NIP-98 events, fetched events). */
  readonly verifier: Verifier;
  readonly relaySource: RelaySource | undefined;
  readonly tapTimeouts: { account: number; relays: number; fetch: number };
  readonly defaultCategories: PublicCategory[] | undefined;
  readonly upkeepOptions: UpkeepOptions;
  readonly #opts: NostrPushOptions;
  /** The origin of the `gateway` option. */
  readonly #configured: string | undefined;
  readonly #presence: SignerPresence;
  readonly #signTimeoutMs: number;
  #store: RecordStore | undefined;

  #account: string | null | undefined;
  #persisted: ManagerState | undefined;
  #records: RoutingRecord[] = [];
  #gw: LoadedGateway | undefined;
  #pm: Promise<PushManagerLike> | undefined;
  #verified: { account: string; origin: string; presence: SignerPresenceState } | undefined;
  #presenceSettled = false;
  #presenceReady: Promise<void> | undefined;
  #busy: Busy[] = [];
  #lastOutcome: PushState["lastOutcome"] = null;
  #snapshot: PushState;
  readonly #listeners = new Set<(s: PushState) => void>();
  readonly #syncHandlers = new Set<(e: { account: string }) => void>();
  readonly #clickHandlers = new Set<(c: NotificationClick) => void | Promise<void>>();
  /** Clicks waiting for the first handler. */
  readonly #clicks: NotificationClick[] = [];
  readonly #life = new AbortController();
  readonly #accountWaiters = new Set<() => void>();
  #fetcher: EventFetcher | undefined;
  #loading: Promise<unknown> | undefined;
  /** The cold-tap fragment handled last (a second call does not take it again). */
  #coldHref: string | undefined;

  #started: Promise<void> | undefined;
  #disposed = false;
  #cleanups: (() => void)[] = [];
  #channel: ReturnType<NonNullable<PlatformSeams["broadcastChannel"]>> | undefined;
  #upkeepRun: Promise<string[]> | undefined;
  /** Lists the app gave in this page (design 259 §6), and ids the gateway found too large. */
  readonly #kept: Kept = new Map();
  readonly privateLists = new Map<string, string>();
  readonly #tooLarge = new Set<string>();
  /** One list upload at a time per account. */
  readonly #listRuns = new Map<string, Promise<unknown>>();
  #upkeepAgain = false;
  #lastUpkeepAt: number | undefined;

  constructor(opts: NostrPushCoreOptions) {
    if (typeof opts.verifier !== "function") {
      throw new TypeError("the manager needs a verifier (@nostr-push/sdk/verify)");
    }
    this.verifier = opts.verifier;
    if (opts.store && typeof opts.store.updateValue !== "function") {
      throw new TypeError("the manager needs a RecordStore with updateValue");
    }
    const ms = positive(opts.signTimeoutMs, 120_000, "signTimeoutMs");
    const t = opts.tapTimeouts ?? {};
    this.tapTimeouts = {
      account: positive(t.account, 10_000, "tapTimeouts.account"),
      relays: positive(t.relays, 8_000, "tapTimeouts.relays"),
      fetch: positive(t.fetch, 8_000, "tapTimeouts.fetch"),
    };
    if (
      opts.relays !== undefined &&
      !Array.isArray(opts.relays) &&
      typeof opts.relays !== "function"
    ) {
      throw new TypeError("relays must be an array or a function");
    }
    this.relaySource = opts.relays;
    if (opts.defaultCategories !== undefined) {
      checkCategories(opts.defaultCategories);
    }
    // Throws for a URL that is not one.
    this.#configured = opts.gateway === undefined ? undefined : gatewayOrigin(opts.gateway);
    this.#opts = opts;
    this.#signTimeoutMs = ms;
    this.#presence = opts.presence ?? UNKNOWN_PRESENCE;
    this.#presenceSettled = !this.#presence.whenReady;
    this.#store = opts.store;
    this.platform = resolvePlatform(opts.platform);
    this.defaultCategories = opts.defaultCategories;
    this.upkeepOptions = opts.upkeep ?? {};
    this.#snapshot = frozen(this.#compute());
  }

  // ---- Ctx ----

  store(): RecordStore {
    this.#store ??= new IndexedDbRecordStore();
    return this.#store;
  }

  account(): string | null | undefined {
    return this.#account;
  }

  now(): number {
    return this.platform.now();
  }

  lock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(this.platform.locks, fn);
  }

  async read(): Promise<ManagerState> {
    const s = await loadOrBootstrap(this.store(), this.now());
    this.#persisted = s;
    this.#records = await this.store().listRecords();
    this.#dropUnusedGateway();
    this.#emit();
    return s;
  }

  /**
   * A loaded gateway nothing is registered at, while registrations exist at another one
   * (another tab moved the device): forgotten, and the device gateway is loaded instead.
   */
  #dropUnusedGateway(): void {
    const gw = this.#gw;
    if (
      !gw ||
      liveRecords(this.#records, gw.api).length > 0 ||
      !gatewayInUse(this.#records, gw.api)
    ) {
      return;
    }
    this.#gw = undefined;
    this.#verified = undefined;
    const target = this.gatewayTarget();
    if (this.#started && target !== undefined && !this.#disposed) {
      this.#loadVisibly(target).catch(() => undefined);
    }
  }

  cached(): ManagerState | undefined {
    return this.#persisted;
  }

  async records(): Promise<RoutingRecord[]> {
    this.#records = await this.store().listRecords();
    return this.#records;
  }

  async #write(fn: (s: ManagerState) => ManagerState | undefined): Promise<boolean> {
    if (!this.#persisted) {
      // Never the first value under the key: bootstrap from the routing records first.
      await this.read();
    }
    // `fn` gets a fresh copy (it may change it in place). The constructor checked that the
    // store has `updateValue` (the default one has).
    const res = await (this.store() as Required<RecordStore>).updateValue<ManagerState>(
      STATE_KEY,
      (cur) => fn(normalize(cur ?? this.#persisted)),
    );
    this.#persisted = normalize(res.value);
    if (res.written) {
      this.#announce();
    }
    this.#records = await this.store().listRecords();
    this.#emit();
    return res.written;
  }

  commit(
    pubkey: string,
    epoch: number,
    mode: CommitMode,
    patch: (a: AccountState) => AccountState,
    device?: (d: DeviceState) => DeviceState,
  ): Promise<boolean> {
    const now = this.now();
    return this.#write((s) => casAccount(s, pubkey, epoch, mode, now, patch, device));
  }

  async update(fn: (s: ManagerState) => ManagerState | undefined): Promise<ManagerState> {
    await this.#write(fn);
    return this.#persisted ?? emptyState();
  }

  gateway(): LoadedGateway | undefined {
    return this.#gw;
  }

  describe = loadedGateway;

  /** Fetches `origin`'s metadata without selecting it. */
  async #fetchGateway(origin: string): Promise<LoadedGateway | FailOutcome> {
    const loader = new NostrPushClient({
      gateway: origin,
      store: this.store(),
      signer: neverSigner(""),
      fetch: this.platform.fetch,
    });
    let meta: GatewayMetadata | undefined;
    try {
      meta = await loader.metadata(true);
      return this.describe(loader.origin, meta);
    } catch (e) {
      const o = classifyError(e);
      // No metadata there (404), or metadata that cannot be read: not a nostr-push gateway
      // (never `needsRepair`: no registration is wrong). Network errors and 5xx stay `retryLater`.
      return meta || o.gateway?.status === 404 ? notAGateway(e) : o;
    }
  }

  /**
   * Selects `gw`; the first time, starts the NIP-11 back-link check of its attached relays
   * (`info.attachedRelays` lists the confirmed ones once it ends). Not with the app's `relays`:
   * they are authoritative, so attached relays are never used (and never asked).
   */
  #select(gw: LoadedGateway): void {
    this.#gw = gw;
    // DM consent is for one gateway (design §5.2): with another one selected it is dropped,
    // and the DM choice with it, so the state shows what `enable` would send.
    void this.update((s) => {
      let changed: ManagerState | undefined;
      for (const a of Object.values(s.accounts)) {
        if (a.dmConsent && a.dmConsent.gateway !== gw.origin) {
          delete a.dmConsent;
          if (a.desired) {
            a.desired.dm = false;
          }
          changed = s;
        }
        // A gateway with private mutes off may drop them meanwhile: send again once back (B1).
        if (a.privateMutes?.sent && !gw.info.privateMutes) {
          delete a.privateMutes.sent;
          changed = s;
        }
      }
      return changed;
    }).catch(() => undefined);
    if (!gw.attached && !this.relaySource) {
      const listed = gw.meta.attached_relays;
      gw.attached = confirmAttachedRelays(
        gw.origin,
        Array.isArray(listed) ? listed : [],
        nip11Fetch(this.platform.fetch, NIP11_TIMEOUT_MS),
      ).catch(() => []);
      void gw.attached.then((attachedRelays) => {
        if (attachedRelays.length > 0) {
          gw.info = { ...gw.info, attachedRelays };
          if (this.#gw === gw) {
            this.#emit();
          }
        }
      });
    }
    this.#emit();
  }

  async loadGateway(origin: string): Promise<LoadedGateway | FailOutcome> {
    const gw = await this.#fetchGateway(origin);
    // Never replaces another loaded gateway (only `setGateway` does).
    if (!("ok" in gw) && (!this.#gw || this.#gw.origin === gw.origin)) {
      this.#select(gw);
    }
    return gw;
  }

  /**
   * Loads the device's gateway at `start()` or after another tab moved the device, visibly:
   * `busy: "loadGateway"` meanwhile, and a failure in `lastOutcome`.
   */
  #loadVisibly(origin: string): Promise<Outcome<unknown>> {
    return this.#op("loadGateway", "loadGateway", async () => {
      const gw = await this.loadGateway(origin);
      return "ok" in gw ? gw : ok(gw);
    });
  }

  /** The origin of the device gateway while it has live registrations (`state.deviceGateway`). */
  #deviceGateway(): string | undefined {
    const d = this.#persisted?.device;
    return liveRecords(this.#records, d?.api).length > 0 ? d?.gateway : undefined;
  }

  /** The device gateway while it has live registrations, else the configured one. */
  gatewayTarget(): string | undefined {
    return this.#deviceGateway() ?? this.#configured ?? this.#persisted?.device.gateway;
  }

  pushManager(): Promise<PushManagerLike> {
    if (!this.#pm) {
      const sw = this.platform.serviceWorker;
      if (!sw) {
        return Promise.reject(new Error("no service worker"));
      }
      const pm = withTimeout(sw.ready, SW_READY_TIMEOUT_MS, "service worker ready").then(
        (r) => r.pushManager,
      );
      this.#pm = pm;
      pm.catch(() => {
        if (this.#pm === pm) {
          this.#pm = undefined;
        }
      });
    }
    return this.#pm;
  }

  /** Throws `SignerMismatchError` unless `account` is the active account. */
  #active(account: string): void {
    if (this.#account !== account) {
      throw new SignerMismatchError(account, this.#account ?? "");
    }
  }

  /**
   * Requests of `gw`'s operation clients get its loaded metadata without another round trip.
   * With `account`, nothing is sent once another account is active (design §4).
   */
  #opFetch(gw: LoadedGateway, account?: string): typeof fetch {
    const wellKnown = `${gw.origin}${WELL_KNOWN_PATH}`;
    return async (input, init) => {
      if (account !== undefined) {
        this.#active(account);
      }
      return (init?.method ?? "GET") === "GET" && String(input) === wellKnown
        ? new Response(JSON.stringify(gw.meta))
        : this.platform.fetch(input, init);
    };
  }

  client(signer: Nip07Signer, gw: LoadedGateway, account?: string): NostrPushClient {
    return new NostrPushClient({
      gateway: gw.origin,
      store: this.store(),
      signer,
      fetch: this.#opFetch(gw, account),
      now: () => Math.floor(this.now() / 1000),
    });
  }

  #rawSigner(account: string): Nip07Signer | undefined {
    const s = this.#opts.signer;
    return typeof s === "function" ? s(account) : (s ?? windowNostrSigner());
  }

  /** Every signer call bounded by `signTimeoutMs` (→ `signerUnavailable`). */
  #timed(signer: Nip07Signer): Nip07Signer {
    const timed = <T>(call: () => T | Promise<T>): Promise<T> =>
      withTimeout(Promise.resolve().then(call), this.#signTimeoutMs, "signer");
    const nip44 = signer.nip44;
    return {
      getPublicKey: () => timed(() => signer.getPublicKey()),
      signEvent: (t) => timed(() => signer.signEvent(t)),
      ...(nip44
        ? {
            nip44: {
              encrypt: (pubkey: string, text: string) => timed(() => nip44.encrypt(pubkey, text)),
            },
          }
        : {}),
    };
  }

  boundSigner(account: string): Nip07Signer | undefined {
    const raw = this.#rawSigner(account);
    return raw
      ? bindSignerWith(
          this.#timed(raw),
          account,
          () => this.#account,
          (e) =>
            // Bounded like the signer: a hanging verifier cannot hold the lock.
            withTimeout(Promise.resolve(this.verifier(e)), this.#signTimeoutMs, "verify"),
        )
      : undefined;
  }

  opSigner(account: string): Nip07Signer | undefined {
    const bound = this.boundSigner(account);
    if (!bound) {
      return undefined;
    }
    return {
      ...bound,
      getPublicKey: async () => {
        this.#active(account);
        return account;
      },
    };
  }

  presence(account: string): SignerPresenceState {
    try {
      return this.#presence.state(account);
    } catch {
      return "unknown";
    }
  }

  presenceSettled(): boolean {
    return this.#presenceSettled;
  }

  async verifyAccount(
    account: string,
    origin = this.#gw?.origin,
  ): Promise<FailOutcome | undefined> {
    const v = this.#verified;
    if (v?.account === account && v.origin === origin && v.presence === this.presence(account)) {
      return undefined;
    }
    const bound = this.boundSigner(account);
    if (!bound) {
      return fail("signerUnavailable");
    }
    try {
      await bound.getPublicKey();
    } catch (e) {
      return classifyError(e);
    }
    if (origin) {
      this.#verified = { account, origin, presence: this.presence(account) };
    }
    return undefined;
  }

  touch(): void {
    this.#emit();
  }

  // ---- state ----

  #compute(): PushState {
    const s = this.#persisted;
    const account = this.#account;
    const n = this.platform.notification;
    const permission = n ? n.permission : "unsupported";
    const a = typeof account === "string" ? s?.accounts[account] : undefined;
    const status: PushState["status"] =
      !s || account === undefined
        ? "loading"
        : account === null
          ? "noAccount"
          : a?.enabled
            ? "on"
            : "off";
    let attention: PushState["attention"] = null;
    if (a?.enabled) {
      attention =
        permission !== "granted"
          ? "permission"
          : a.attention === "repair"
            ? "repair"
            : a.pending
              ? "pending"
              : null;
    }
    const on = status === "on" && a !== undefined;
    const privateMutes = on ? pm.privateMutesState(a, this.#gw) : null;
    // A kind 10000 with encrypted content whose private entries the gateway does not apply.
    const encrypted =
      !!this.#kept.get(account as string)?.get(10000)?.content &&
      !(privateMutes?.on && !privateMutes.stale);
    return {
      support: this.platform.support(),
      permission,
      account,
      signer: !this.#presenceSettled
        ? "pending"
        : typeof account === "string"
          ? this.presence(account)
          : "unknown",
      gateway: this.#gw ? structuredClone(this.#gw.info) : null,
      deviceGateway: this.#deviceGateway() ?? null,
      status,
      desired: a?.desired ? this.#desiredView(a) : null,
      applied: a?.applied ? publicApplied(a.applied) : null,
      attention,
      busy: this.#busy.at(-1) ?? null,
      lastOutcome: this.#lastOutcome,
      otherAccounts: otherAccountsOf(this.#records, s?.device.api ?? this.#gw?.api, account),
      lists: on ? listsState(a, this.#gw, encrypted) : null,
      privateMutes: on ? privateMutes : null,
    };
  }

  /** Desired categories not chosen yet show what `enable` (or the gateway) will use. */
  #desiredView(a: AccountState): ManagedSettings {
    const d = a.desired as NonNullable<AccountState["desired"]>;
    const gw = this.#gw;
    const fallback = this.defaultCategories ?? gw?.info.categories ?? [];
    return {
      categories: [
        ...(d.categories ??
          a.applied?.categories ??
          (gw ? advertisedOnly(fallback, gw) : fallback)),
      ],
      dm: d.dm,
      ...withFrom(d.from ?? a.applied?.from),
    };
  }

  #emit(): void {
    const next = this.#compute();
    if (sameState(next, this.#snapshot)) {
      return;
    }
    this.#snapshot = frozen(next);
    for (const l of [...this.#listeners]) {
      try {
        l(this.#snapshot);
      } catch {
        // A listener's error is its own.
      }
    }
  }

  get state(): PushState {
    return this.#snapshot;
  }

  getSnapshot = (): PushState => this.#snapshot;

  subscribe = (listener: (s: PushState) => void): (() => void) => {
    this.#listeners.add(listener);
    listener(this.#snapshot);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  // ---- operations ----

  #alive(): void {
    if (this.#disposed) {
      throw new Error("the manager was disposed");
    }
  }

  #log(op: string, summary: string): void {
    try {
      this.#opts.log?.(op, summary);
    } catch {
      // The log sink's error is its own.
    }
  }

  /**
   * Runs an operation: busy flag, outcome, log. `sign`: it may sign, so it first waits
   * (bounded) for the signer library to finish its start-up (design §4); `enable` does not
   * (its permission prompt must follow the tap).
   */
  async #op<T>(
    name: string,
    busy: Busy,
    fn: () => Promise<Outcome<T>>,
    sign?: boolean,
  ): Promise<Outcome<T>> {
    this.#alive();
    this.#busy.push(busy);
    this.#emit();
    let out: Outcome<T>;
    try {
      // The operation is for the account (and its epoch) as it was when called (design §4, §5.2):
      // after a wait for the signer's start-up, another account (or a dispose) refuses it, and so
      // does a disable of that account meanwhile (also when another tab enabled it again), so an
      // older edit never overwrites a newer choice. Without a wait `fn` starts synchronously and
      // captures both itself.
      const account = this.#account as string;
      const was = this.#persisted;
      if (sign && !this.#presenceSettled) {
        await this.#settlePresence();
      }
      out =
        account !== this.#account || this.#disposed
          ? fail("accountMismatch")
          : was && epochOf(was, account) !== epochOf(this.#persisted as ManagerState, account)
            ? fail("cancelled")
            : await fn();
      // After an operation that may create, re-create or change what the gateway needs, the
      // kept lists it lacks are sent (design 259 §7), also after a committed re-create followed by
      // a failed change; a failure there is only in `state.lists`.
      if (sign || name === "enable") {
        await this.#sendLists(account).catch(() => null);
      }
    } catch (e) {
      out = classifyError(e);
    } finally {
      // Its own entry (pushed above): the latest of its kind.
      this.#busy.splice(this.#busy.lastIndexOf(busy), 1);
    }
    // The outcome itself (also the caller's), named as in the log line.
    this.#lastOutcome = out.ok ? null : Object.assign(out, { op: name });
    this.#log(name, out.ok ? "ok" : safeSummary(out));
    this.#emit();
    return out;
  }

  async setAccount(pubkey?: string | null): Promise<void> {
    this.#alive();
    // `undefined`: unknown again, as before the first call.
    const next = pubkey == null ? pubkey : checkPubkey(pubkey);
    if (next === this.#account) {
      return;
    }
    this.#account = next;
    this.#emit();
    for (const w of [...this.#accountWaiters]) {
      w();
    }
    if (this.#started && typeof next === "string") {
      // Not awaited: the upkeep may wait for the lock behind a user's operation.
      void this.#upkeep();
    }
  }

  async #settlePresence(): Promise<void> {
    const ready = this.#presence.whenReady;
    if (!ready) {
      return;
    }
    this.#presenceReady ??= withTimeout(
      Promise.resolve().then(() => ready.call(this.#presence)),
      PRESENCE_READY_TIMEOUT_MS,
      "signer presence",
    )
      .catch(() => undefined)
      .then(() => {
        this.#presenceSettled = true;
        this.#emit();
      });
    await this.#presenceReady;
  }

  setGateway(url: string, opts: { verifyAccount?: boolean } = {}): Promise<Outcome<GatewayInfo>> {
    this.#alive();
    if (typeof url !== "string") {
      throw new TypeError("gateway must be a string");
    }
    return this.#op("setGateway", "update", async () => {
      let origin: string;
      try {
        origin = gatewayOrigin(url.trim());
      } catch (e) {
        return fail("refused", { detail: "invalidGateway", cause: e });
      }
      const support = this.platform.support();
      if (support !== "supported") {
        return fail("unsupported", { detail: support === "installRequired" ? support : "browser" });
      }
      await this.read();
      const gw = await this.#fetchGateway(origin);
      if ("ok" in gw) {
        return gw;
      }
      if (gatewayInUse(this.#records, gw.api)) {
        return life.gatewayInUseOutcome();
      }
      // Selected only once every step passed: a failure leaves the loaded gateway as it was.
      await this.#settlePresence();
      if (opts.verifyAccount) {
        const account = this.#account;
        if (typeof account !== "string") {
          return fail("noAccount");
        }
        if (this.presence(account) === "none") {
          return fail("signerUnavailable", { detail: "readOnlySigner" });
        }
        this.#verified = undefined;
        const refused = await this.verifyAccount(account, gw.origin);
        if (refused) {
          return refused;
        }
      }
      try {
        await this.pushManager();
      } catch (e) {
        return fail("failed", { detail: "serviceWorker", cause: e });
      }
      // Another tab may have enabled at another gateway during the waits above.
      if (gatewayInUse(await this.records(), gw.api)) {
        return life.gatewayInUseOutcome();
      }
      this.#select(gw);
      return ok(gw.info);
    });
  }

  clearGateway(): void {
    this.#alive();
    const gw = this.#gw;
    if (!gw || liveRecords(this.#records, gw.api).length > 0) {
      return;
    }
    this.#gw = undefined;
    this.#verified = undefined;
    this.#emit();
  }

  start(): Promise<void> {
    this.#alive();
    this.#started ??= this.#start();
    return this.#started;
  }

  async #start(): Promise<void> {
    this.#listen();
    void this.#settlePresence();
    if (this.#opts.listen?.coldTap !== false) {
      void this.handleColdTap().catch(() => false);
    }
    let loaded: () => void = () => {};
    this.#loading = new Promise<void>((r) => {
      loaded = r;
    });
    try {
      await this.read();
      const configured = this.#configured;
      const target = this.gatewayTarget();
      if (target && (await this.#loadVisibly(target)).ok) {
        this.pushManager().catch(() => undefined);
      }
      if (configured && target && configured !== target) {
        // The device gateway with live registrations wins over the configured one (a failed
        // load of it is reported first).
        this.#lastOutcome ??= { ...life.gatewayInUseOutcome(), op: "loadGateway" };
        this.#emit();
      }
    } catch {
      // Upkeep below and later triggers retry.
    }
    loaded();
    await this.#upkeep();
  }

  /**
   * One upkeep at a time; a trigger that arrives during a run (e.g. endpoint-changed) runs it
   * once more after it, and its caller waits for that run.
   */
  #upkeep(): Promise<string[]> {
    if (this.#disposed) {
      return Promise.resolve([]);
    }
    if (this.#upkeepRun) {
      this.#upkeepAgain = true;
    } else {
      this.#upkeepRun = this.#upkeepLoop();
    }
    return this.#upkeepRun;
  }

  async #upkeepLoop(): Promise<string[]> {
    this.#busy.push("upkeep");
    this.#emit();
    let flagged: string[] = [];
    try {
      do {
        this.#upkeepAgain = false;
        this.#lastUpkeepAt = this.now();
        flagged = await keep.upkeep(this).catch(() => [] as string[]);
      } while (this.#upkeepAgain && !this.#disposed);
    } finally {
      // Its own entry (pushed above): the latest of its kind.
      this.#busy.splice(this.#busy.lastIndexOf("upkeep"), 1);
      this.#upkeepRun = undefined;
      this.#emit();
    }
    // Kept lists the gateway lacks (a subscription another tab re-created, an upload that failed).
    for (const account of this.#kept.keys()) {
      void this.#sendLists(account).catch(() => null);
    }
    this.#autoRepair(flagged);
    return flagged;
  }

  #autoRepair(flagged: string[]): void {
    const account = this.#account;
    if (
      this.upkeepOptions.autoRepair !== "whenSignerReady" ||
      typeof account !== "string" ||
      this.#disposed
    ) {
      return;
    }
    const needs =
      flagged.includes(account) || this.#persisted?.accounts[account]?.attention === "repair";
    if (needs && this.presence(account) === "silent") {
      void this.#op("repair", "repair", () =>
        keep.repair(this, { allowSubscribe: false, applyPending: false }),
      );
    }
  }

  #throttledUpkeep = (): void => {
    if (this.upkeepOptions.onVisible === false) {
      return;
    }
    const min = this.upkeepOptions.minIntervalMs ?? 3_600_000;
    if (this.#lastUpkeepAt !== undefined && this.now() - this.#lastUpkeepAt < min) {
      return;
    }
    void this.#upkeep();
  };

  /** The channel to other tabs, opened on first use (commits before `start()` are announced too). */
  #openChannel(): ReturnType<NonNullable<PlatformSeams["broadcastChannel"]>> | undefined {
    if (!this.#channel && !this.#disposed) {
      try {
        this.#channel = this.platform.broadcastChannel?.(CHANNEL);
      } catch {
        // Other tabs re-read on focus.
      }
    }
    return this.#channel;
  }

  #announce(): void {
    try {
      this.#openChannel()?.postMessage({ type: "state" });
    } catch {
      // Other tabs re-read on focus.
    }
  }

  #reloadQuietly = (): void => {
    if (!this.#disposed) {
      this.read().catch(() => undefined);
    }
  };

  #listen(): void {
    const p = this.platform;
    /** Listens on `target` (any of the platform's event targets) until `dispose()`. */
    const on = (target: unknown, type: string, l: (e: { data: unknown }) => void) => {
      const t = target as EventTargetLike | undefined;
      if (!t) {
        return;
      }
      t.addEventListener(type, l as () => void);
      this.#cleanups.push(() => t.removeEventListener(type, l as () => void));
    };
    const sw = p.serviceWorker;
    if (this.#opts.listen?.serviceWorkerMessages !== false && sw) {
      on(sw, "message", (e) => {
        void this.handleMessage(e.data).catch(() => false);
      });
      // Messages queued before this listener existed are delivered now.
      sw.startMessages?.();
    }
    const channel = this.#openChannel();
    on(channel, "message", (e) => {
      if ((e.data as { type?: unknown } | null)?.type === "state") {
        this.#reloadQuietly();
      }
    });
    const doc = p.document;
    const onVisible = () => {
      if (doc?.visibilityState !== "visible") {
        return;
      }
      if (!channel) {
        this.#reloadQuietly();
      }
      this.#throttledUpkeep();
    };
    on(doc, "visibilitychange", onVisible);
    on(p.window, "online", this.#throttledUpkeep);
    if (!channel) {
      on(p.window, "focus", this.#reloadQuietly);
    }
    const permissions = p.permissions;
    if (permissions) {
      const changed = () => {
        this.#emit();
        void this.#upkeep();
      };
      let cancelled = false;
      let off: (() => void) | undefined;
      permissions
        .query({ name: "notifications" })
        .then((status) => {
          if (cancelled) {
            return;
          }
          status.addEventListener("change", changed);
          off = () => status.removeEventListener("change", changed);
        })
        .catch(() => undefined);
      this.#cleanups.push(() => {
        cancelled = true;
        off?.();
      });
    }
    const onChange = this.#presence.onChange;
    if (onChange) {
      const unsubscribe = onChange.call(this.#presence, () => {
        this.#emit();
        this.#autoRepair([]);
      });
      this.#cleanups.push(unsubscribe);
    }
  }

  async handleMessage(data: unknown): Promise<boolean> {
    this.#alive();
    if (!isNostrPushMessage(data)) {
      return false;
    }
    const type = (data as { type: string }).type;
    if (type === MESSAGE_CLICK) {
      const routing = (data as { notification?: unknown }).notification;
      void this.#deliver(
        runTap(this, typeof routing === "object" && routing !== null ? routing : {}, "warm"),
      );
    } else if (type === MESSAGE_ENDPOINT_CHANGED) {
      await this.#upkeep();
    } else if (type === MESSAGE_SYNC) {
      const to = (data as { to?: unknown }).to;
      if (typeof to === "string") {
        this.sync(to);
      }
    }
    return true;
  }

  // ---- taps ----

  // Fields, as `describe`: `withOptIn` puts its own in their place.
  tapTakes: TapCtx["tapTakes"] = isPublicCategory;
  tapCheck = checkTappedEventWith;
  tapTarget: TapCtx["tapTarget"] = tapTarget;

  get signal(): AbortSignal {
    return this.#life.signal;
  }

  fetcher(): EventFetcher {
    this.#fetcher ??=
      this.#opts.fetcher ??
      builtinFetcher({
        // Per relay well under the fetch budget: silent relays cannot hold back the rest.
        timeoutMs: this.tapTimeouts.fetch / 2,
        // Without a WebSocket the call throws and the relay is skipped.
        webSocket: (url) => (this.platform.webSocket as (url: string) => WebSocketLike)(url),
      });
    return this.#fetcher;
  }

  async loaded(): Promise<LoadedGateway | undefined> {
    await this.#loading;
    return this.#gw;
  }

  whenAccount(account: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        clearTimeout(grace);
        this.#accountWaiters.delete(check);
        resolve();
      };
      const check = () => {
        const now = this.#account;
        if (now === account || this.#disposed) {
          done();
          return;
        }
        // Another known account: done after a short grace (a switch in progress), unless the
        // account changes again meanwhile. Unknown (`undefined`) or signed out: keep waiting.
        clearTimeout(grace);
        grace = typeof now === "string" ? setTimeout(done, OTHER_ACCOUNT_GRACE_MS) : undefined;
      };
      const timer = setTimeout(done, ms);
      this.#accountWaiters.add(check);
      check();
    });
  }

  async #deliver(pending: Promise<NotificationClick>): Promise<void> {
    let click: NotificationClick;
    try {
      click = await pending;
    } catch {
      return;
    }
    if (this.#disposed) {
      return;
    }
    // Log-safe: no ids, accounts, relays or content.
    this.#log(
      "tap",
      `${click.source} ${click.type} ${click.failure ?? (click.target ? "target" : "none")}`,
    );
    this.#clicks.push(click);
    if (this.#clicks.length > MAX_CLICKS) {
      this.#clicks.shift();
    }
    this.#flush();
  }

  /**
   * Delivers the waiting clicks, one at a time, to the handlers registered at that moment: a
   * handler that unsubscribes on its first click leaves the rest waiting for the next one.
   * (`dispose()` clears the handlers, so nothing is delivered after it.)
   */
  #flush(): void {
    while (this.#clicks.length > 0 && this.#clickHandlers.size > 0) {
      const click = this.#clicks.shift() as NotificationClick;
      // Computed at delivery: the active account may have changed while it waited.
      const c = {
        ...click,
        forActiveAccount: click.account !== null && click.account === this.#account,
      };
      for (const h of [...this.#clickHandlers]) {
        try {
          void Promise.resolve(h(c)).catch(() => undefined);
        } catch {
          // A handler's error is its own.
        }
      }
    }
  }

  onNotificationClick(handler: (click: NotificationClick) => void | Promise<void>): () => void {
    this.#alive();
    if (typeof handler !== "function") {
      throw new TypeError("onNotificationClick takes a function");
    }
    this.#clickHandlers.add(handler);
    // Later, to whichever handlers are registered then (subscribe, unsubscribe, subscribe).
    queueMicrotask(() => this.#flush());
    return () => {
      this.#clickHandlers.delete(handler);
    };
  }

  async handleColdTap(): Promise<boolean> {
    this.#alive();
    const href = this.platform.location?.href;
    if (!href || href === this.#coldHref) {
      return false;
    }
    this.#coldHref = href;
    const clear =
      this.#opts.clearTapFragment ??
      ((url: URL) => {
        const h = this.platform.history;
        h?.replaceState(h.state, "", url.href);
      });
    let pending: { click: Promise<NotificationClick> } | undefined;
    try {
      pending = await coldTap(this, href, clear);
    } catch {
      return false;
    }
    if (!pending) {
      return false;
    }
    void this.#deliver(pending.click);
    return true;
  }

  sync(account: string): void {
    for (const h of [...this.#syncHandlers]) {
      try {
        h({ account });
      } catch {
        // A handler's error is its own.
      }
    }
  }

  on(event: "sync", handler: (e: { account: string }) => void): () => void {
    this.#alive();
    if (event !== "sync") {
      throw new TypeError(`unknown event ${String(event)}`);
    }
    this.#syncHandlers.add(handler);
    return () => {
      this.#syncHandlers.delete(handler);
    };
  }

  enable(input: EnableInput = {}): Promise<Outcome<PushSettings>> {
    this.#alive();
    if (input.categories !== undefined) {
      checkCategories(input.categories);
    }
    if (input.from !== undefined) {
      checkFrom(input.from);
    }
    // Without start() or setGateway() nothing else starts the wait for the signer extension.
    void this.#settlePresence();
    return this.#op("enable", "enable", () => life.enable(this, input));
  }

  disable(opts: { account?: string } = {}): Promise<Outcome<{ pendingDeletes: number }>> {
    this.#alive();
    const target = opts.account === undefined ? undefined : checkPubkey(opts.account);
    return this.#op("disable", "disable", async () => {
      const account = target ?? this.#account;
      if (typeof account !== "string") {
        return fail("noAccount");
      }
      this.privateLists.delete(account);
      return life.disable(this, account);
    });
  }

  setCategories(categories: PublicCategory[]): Promise<Outcome<PushSettings | null>> {
    this.#alive();
    const checked = checkCategories(categories);
    return this.#op(
      "setCategories",
      "update",
      () => life.edit(this, { categories: checked }),
      true,
    );
  }

  setFrom(from: SenderFilter): Promise<Outcome<PushSettings | null>> {
    this.#alive();
    const checked = checkFrom(from);
    return this.#op("setFrom", "update", () => life.edit(this, { from: checked }), true);
  }

  setDm(dm: false | DmConsent): Promise<Outcome<PushSettings | null>> {
    this.#alive();
    if (dm !== false && (typeof dm !== "object" || dm === null)) {
      throw new TypeError("setDm takes false or createDmConsent()");
    }
    return this.#op("setDm", "update", () => life.edit(this, { dm }), true);
  }

  createDmConsent(): DmConsent {
    this.#alive();
    const account = typeof this.#account === "string" ? this.#account : "";
    const s = this.#persisted;
    return makeConsent({
      account,
      gateway: this.#gw?.origin ?? s?.device.gateway,
      epoch: s ? epochOf(s, account) : -1,
    });
  }

  async updateLists(lists: NostrEvent[]): Promise<Outcome<ListUpload | null>> {
    this.#alive();
    if (!Array.isArray(lists)) {
      throw new TypeError("lists must be an array");
    }
    // A feed, not a user operation: no busy flag, no lastOutcome; logged only when it sent.
    const checked = await checkLists(this.verifier, lists);
    const account = checked[0]?.pubkey;
    if (account === undefined || this.#disposed) {
      return ok(null);
    }
    keepLists(this.#kept, checked);
    const out = (await this.#sendLists(account).catch(classifyError)) ?? ok(null);
    if (!out.ok || out.value) {
      this.#log("updateLists", out.ok ? (out.value as ListUpload).outcome : safeSummary(out));
    }
    return out;
  }

  /**
   * Sends `account`'s kept lists the gateway needs and lacks (design 259 §5 step 3), one run
   * at a time per account. Never signs.
   */
  #sendLists(account: string): Promise<Outcome<ListUpload> | null> {
    const run = (this.#listRuns.get(account) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (this.#disposed ? null : sendKept(this, this.#kept, this.#tooLarge, account)));
    this.#listRuns.set(account, run);
    return run;
  }

  setPrivateMutes(
    tags: string[][] | null,
    ack?: { operatorReads: true },
  ): Promise<Outcome<PushSettings | null>> {
    this.#alive();
    const json = tags === null ? null : pm.privateList(tags);
    if (ack !== undefined && (ack as { operatorReads?: unknown })?.operatorReads !== true) {
      throw new TypeError("ack is { operatorReads: true }");
    }
    return this.#op(
      "setPrivateMutes",
      "update",
      () => pm.setPrivateMutes(this, json, ack !== undefined),
      true,
    );
  }

  refresh(opts: { interactive?: boolean } = {}): Promise<Outcome<PushSettings>> {
    this.#alive();
    return this.#op("refresh", "refresh", () => life.refresh(this, opts.interactive ?? true), true);
  }

  repair(): Promise<Outcome> {
    this.#alive();
    return this.#op(
      "repair",
      "repair",
      async () => {
        const account = this.#account as string;
        const out = await keep.repair(this, { allowSubscribe: true });
        // Then a clear or the private mute list the gateway lacks (design 263 §5.3).
        const synced = out.ok
          ? await this.lock(async () =>
              pm.syncPrivateMutes(this, account, epochOf(await this.read(), account)),
            )
          : out;
        return synced.ok ? out : synced;
      },
      true,
    );
  }

  sendTest(): Promise<Outcome> {
    this.#alive();
    return this.#op("sendTest", "update", () => life.sendTest(this));
  }

  withClient<T>(
    fn: (client: NostrPushClient, ctx: LowLevelContext) => Promise<T>,
  ): Promise<Outcome<T>> {
    this.#alive();
    if (typeof fn !== "function") {
      throw new TypeError("withClient takes a function");
    }
    return this.#op("withClient", "update", () => life.withClient(this, fn), true);
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#life.abort();
    for (const c of this.#cleanups.splice(0)) {
      try {
        c();
      } catch {
        // Best effort.
      }
    }
    try {
      this.#channel?.close();
    } catch {
      // Best effort.
    }
    this.#channel = undefined;
    this.#listeners.clear();
    this.#syncHandlers.clear();
    this.#clickHandlers.clear();
    this.#clicks.length = 0;
    for (const w of [...this.#accountWaiters]) {
      w();
    }
  }
}

type Words<S extends string> = S extends `${infer H} ${infer T}` ? H | Words<T> : S;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** `S` if its words are exactly the members of `NostrPush` the facade forwards, else `never`. */
type Complete<S extends string> =
  Same<Words<S>, Exclude<keyof NostrPush, "state" | "getSnapshot" | "subscribe">> extends true
    ? S
    : never;
type MethodNames =
  "setAccount setGateway clearGateway start handleMessage handleColdTap enable disable setCategories setFrom setDm createDmConsent updateLists setPrivateMutes refresh repair sendTest on onNotificationClick withClient dispose";
/**
 * The methods of `NostrPush` the facade forwards (`state`, `getSnapshot`, `subscribe` aside);
 * typecheck fails when one is missing or unknown.
 */
const METHODS = (
  "setAccount setGateway clearGateway start handleMessage handleColdTap enable disable setCategories setFrom setDm createDmConsent updateLists setPrivateMutes refresh repair sendTest on onNotificationClick withClient dispose" satisfies Complete<MethodNames>
).split(" ");

/** What `createNostrPush` returns: the `NostrPush` API only (the manager's internals stay unreachable). */
export const facade = (m: Manager): NostrPush => {
  const api: Record<string, unknown> = {
    get state() {
      return m.state;
    },
    getSnapshot: m.getSnapshot,
    subscribe: m.subscribe,
  };
  const methods = m as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of METHODS) {
    api[k] = (...args: unknown[]) => methods[k]?.(...args);
  }
  return Object.freeze(api) as unknown as NostrPush;
};
