/**
 * Registration client for one gateway (NIP-WP "Registration API").
 *
 * Library-agnostic: it needs a NIP-07-shaped signer (default `window.nostr`), a
 * `RecordStore` shared with the Service Worker, and `fetch`.
 */
import {
  type BridgeProof,
  type ChangeBody,
  type CreateBody,
  type CreateResponse,
  canonicalBase64url,
  type Diagnostics,
  type Entry,
  fillPreferences,
  fillRelays,
  type GatewayMetadata,
  gatewayOrigin,
  type ListResponse,
  type Nip07Signer,
  type NostrEvent,
  offeredRelays,
  type Preferences,
  type PreferencesInput,
  type RelaysInput,
  type RenewResponse,
  type ReplaceEndpointResponse,
  randomId,
  type Settings,
  type TokenResponse,
  unsupportedSources,
  WELL_KNOWN_PATH,
  WIRE_VERSION,
} from "@nostr-push/protocol";
import {
  type PendingActivation,
  type PendingCreate,
  pendingCreateKey,
  type RecordStore,
  type RoutingRecord,
  SELECTED_KEY,
  type SelectedGateway,
} from "@nostr-push/sw/store";
import { EndpointExistsError, NostrPushError, UnsupportedGatewayError } from "./errors.ts";
import { type Auth, request as send, throwIfAborted } from "./http.ts";
import { windowNostrSigner } from "./signer.ts";

/** The JSON form of a browser `PushSubscription` (or a bridge-issued endpoint). */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface CreateInput {
  subscription: PushSubscriptionJson;
  /** Key the endpoint was subscribed with; defaults to the metadata key. */
  vapidPublicKey?: string;
  label?: string | null;
  expiresAt?: number;
  preferences?: PreferencesInput;
  relays?: RelaysInput;
  lists?: NostrEvent[];
  bridgeProof?: BridgeProof;
  /** NIP-44 payload to the gateway pubkey (only if advertised). */
  privateMutes?: string;
}

/**
 * A step after the gateway accepted the create that failed. The record is stored and the
 * subscription exists either way; `settings` in the result is what the gateway holds as far as
 * known.
 */
export type CreateIncomplete =
  | {
      /**
       * The PATCH of a lost create's differences (or the read after its `409`) failed: `change`
       * is not on the gateway, or it is unknown whether it is.
       */
      stage: "settings";
      change: SettingsChange;
      error: unknown;
    }
  | {
      /** A list re-sent alone after `413` was not delivered; send it with `updateLists`. */
      stage: "lists";
      lists: NostrEvent[];
      error: unknown;
    };

export interface CreateResult {
  settings: Settings;
  /** `true` for `201`, `false` for a `200` re-create (stored settings adopted). */
  created: boolean;
  /** An automatic PATCH of a lost create's differences was applied. */
  patched: boolean;
  /**
   * Earlier records of this account at this gateway, retired by this create (one device has
   * one endpoint). Each was DELETEd with its own token where possible; the rest are left to
   * `retryRetiredDeletes`.
   */
  retired: string[];
  /**
   * Follow-up steps that failed after the gateway accepted the create: the PATCH of a lost
   * create's differences and lists re-sent after `413` (a cancellation during them lands here
   * too). Once the gateway answered and the record is stored, `create()` resolves rather than
   * rejects: the new token is the only one that works, so the record is kept. Best-effort steps
   * (retired DELETEs, early activation codes) are retried later and never listed.
   */
  incomplete: CreateIncomplete[];
}

/** Per-call options of every client method that talks to the network. */
export interface CallOptions {
  /** Cancels this call (in addition to the client-wide `signal`). */
  signal?: AbortSignal;
}

export interface ReconcileOptions extends CallOptions {
  /** The device's current push subscription: repairs flagged endpoints and backfills records. */
  subscription?: PushSubscriptionJson;
  /** VAPID key of `subscription`, stored on backfilled records (default: the selected key). */
  vapidPublicKey?: string;
  renewAfterSeconds?: number;
  /**
   * The account, when the app already knows it: skips `signer.getPublicKey()` (which may
   * prompt). A repair that changes the endpoint origin still signs NIP-98 with the signer,
   * and the re-create after an unknown `endpoint_exists` asks the signer for its pubkey and
   * signs with it; it is refused (reported in `failures`) when the signer is another account.
   */
  pubkey?: string;
}

export interface ReconcileFailure {
  id: string;
  stage: "repair" | "renew";
  /** HTTP status and NIP error code when the gateway answered. */
  status?: number;
  code?: string;
  error: unknown;
}

/** A subscription `reconcile` re-created after an unknown `endpoint_exists`. */
export interface ReconcileRecreate {
  /** The flagged subscription that was replaced. */
  from: string;
  /** The subscription now holding the endpoint (usually an existing one, adopted). */
  id: string;
  settings: Settings;
  /**
   * What happened to the replaced record's last known preferences:
   * - `"applied"`: they are on `id` (sent with the create, or PATCHed onto an adopted
   *   subscription);
   * - `"kept"`: not applied on purpose, `id`'s own settings are newer: it was edited after its
   *   creation (`generation` > 1), or it is this device's own create whose response was lost
   *   (its `create_id` is the pending one for this endpoint);
   * - `"none"`: the record had none (written before records kept them), `id` keeps the
   *   gateway's settings;
   * - `"failed"`: they could not be applied (`error`), e.g. the gateway refused them (the
   *   create was then retried without them) or the PATCH failed.
   *
   * On `"none"` and `"failed"` apply the user's preferences with `modify` (`wanted` holds the
   * record's on `"kept"` and `"failed"`).
   */
  preferences: "applied" | "kept" | "none" | "failed";
  /** The replaced record's preferences, when they are not on `id` (`"kept"`, `"failed"`). */
  wanted?: Preferences;
  error?: unknown;
}

export interface ReconcileResult {
  renewed: string[];
  repaired: string[];
  /** Ids whose repair or renew failed (details in `failures`). */
  failed: string[];
  /** Every failure with its stage, status and code (`endpoint_exists` ids are not in `failed`). */
  failures: ReconcileFailure[];
  /** Stale subscriptions dropped because the endpoint belongs to another one (`endpoint_exists`). */
  removed: string[];
  /** Re-creates after an unknown `endpoint_exists` (their ids are also in `repaired`). */
  recreated: ReconcileRecreate[];
}

export type SettingsChange = Omit<ChangeBody, "generation">;

export interface NostrPushClientOptions {
  /** Gateway URL entered by hand or from a relay's `push_gateway`; reduced to its origin. */
  gateway: string;
  store: RecordStore;
  signer?: Nip07Signer;
  fetch?: typeof fetch;
  /** Clock in seconds. */
  now?: () => number;
  /** Lifetime of a stored early activation code (seconds). */
  activationTtlSeconds?: number;
  /** Bound on each network attempt (ms, default 30000). NIP-98 signing is not timed. */
  timeoutMs?: number;
  /** Cancels every request of this client (lifetime abort). */
  signal?: AbortSignal;
}

/** Bound on the best-effort DELETEs of stale records (ms). */
const STALE_DELETE_TIMEOUT_MS = 5000;

interface ReplaceEndpointBody {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  vapid_public_key: string;
  bridge_proof?: BridgeProof;
}

const isEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A `400` the gateway gives to preferences it does not accept (vocabulary or limits). */
const isPreferenceRefusal = (e: NostrPushError): boolean =>
  e.status === 400 && (e.code === "preference" || e.code === "too_many");

export class NostrPushClient {
  readonly origin: string;
  readonly store: RecordStore;
  readonly signer: Nip07Signer;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #activationTtl: number;
  readonly #timeoutMs: number;
  readonly #signal: AbortSignal | undefined;
  #metadata: GatewayMetadata | undefined;

  constructor(opts: NostrPushClientOptions) {
    this.origin = gatewayOrigin(opts.gateway);
    this.store = opts.store;
    this.signer = opts.signer ?? windowNostrSigner();
    this.#fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#activationTtl = opts.activationTtlSeconds ?? 600;
    this.#timeoutMs = opts.timeoutMs ?? 30000;
    this.#signal = opts.signal;
  }

  /**
   * One request with the client-wide and per-call signals and the timeout. Open for modules beside
   * this class (`updateAuthors`), so that no bundle carries a call it does not make.
   */
  request<T>(
    method: string,
    url: string,
    auth: Auth,
    body: unknown,
    opts: CallOptions = {},
    timeoutMs = this.#timeoutMs,
    beforeFetch?: () => Promise<void>,
  ) {
    return send<T>(this.#fetch, method, url, auth, body, {
      signals: [this.#signal, opts.signal],
      timeoutMs,
      ...(beforeFetch ? { beforeFetch } : {}),
    });
  }

  #throwIfAborted(opts: CallOptions): void {
    throwIfAborted([this.#signal, opts.signal]);
  }

  /** Reads `/.well-known/nostr-push.json` (re-read on start; cached otherwise). */
  async metadata(refresh = false, opts: CallOptions = {}): Promise<GatewayMetadata> {
    if (this.#metadata && !refresh) {
      return this.#metadata;
    }
    const { body } = await this.request<GatewayMetadata>(
      "GET",
      `${this.origin}${WELL_KNOWN_PATH}`,
      { type: "none" },
      undefined,
      opts,
    );
    if (!body || body.version !== WIRE_VERSION) {
      throw new UnsupportedGatewayError(body?.version);
    }
    this.#metadata = body;
    return body;
  }

  async api(opts: CallOptions = {}): Promise<string> {
    return (await this.metadata(false, opts)).api.replace(/\/$/, "");
  }

  pubkey(): Promise<string> {
    return this.signer.getPublicKey();
  }

  async #url(path: string, opts: CallOptions = {}): Promise<string> {
    return `${await this.api(opts)}${path}`;
  }

  #nip98(expectedPubkey?: string): Auth {
    return {
      type: "nip98",
      signer: this.signer,
      ...(expectedPubkey !== undefined ? { expectedPubkey } : {}),
    };
  }

  /**
   * The local routing record of a subscription at this gateway, of whichever account (ids are
   * unique per gateway). A current record is preferred to a retired one. Never asks the signer.
   */
  async record(id: string, opts: CallOptions = {}): Promise<RoutingRecord | undefined> {
    const api = await this.api(opts);
    const found = (await this.store.listRecords()).filter((r) => r.gateway === api && r.sub === id);
    return found.find((r) => !r.retired) ?? found[0];
  }

  async #bearer(id: string, opts: CallOptions): Promise<Auth> {
    const r = await this.record(id, opts);
    if (!r) {
      throw new Error("no local token for this subscription");
    }
    return { type: "bearer", token: r.token };
  }

  /** The metadata key or an explicit one, in the NIP's unpadded base64url wire form. */
  #vapidKey(explicit: string | undefined, meta: GatewayMetadata): string {
    return canonicalBase64url(explicit ?? meta.vapid_public_key);
  }

  /**
   * Best-effort bearer DELETE of records just retired, in parallel and bounded; a record is
   * removed locally on `204`/`404`, otherwise left for `retryRetiredDeletes`. Never throws.
   */
  async #deleteStale(records: RoutingRecord[], opts: CallOptions): Promise<void> {
    await Promise.allSettled(
      records.map(async (r) => {
        try {
          await this.request(
            "DELETE",
            `${r.gateway}/subscriptions/${encodeURIComponent(r.sub)}`,
            { type: "bearer", token: r.token },
            undefined,
            opts,
            Math.min(this.#timeoutMs, STALE_DELETE_TIMEOUT_MS),
          );
        } catch (e) {
          if (!(e instanceof NostrPushError && e.status === 404)) {
            return;
          }
        }
        await this.store.deleteRecord(r.gateway, r.sub, r.to);
      }),
    );
  }

  /** Marks a record retired if it still holds `token`; returns the retired record. */
  async #retire(r: RoutingRecord): Promise<RoutingRecord | undefined> {
    const next = await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur && !cur.retired && cur.token === r.token ? { ...cur, retired: true } : undefined,
    );
    return next?.retired && next.token === r.token ? next : undefined;
  }

  /**
   * Create (or re-create) a subscription. `create_id` is persisted before sending and reused
   * when a previous create for the same endpoint never returned.
   */
  create(input: CreateInput, opts: CallOptions = {}): Promise<CreateResult> {
    return this.#create(input, opts, undefined);
  }

  /**
   * `owner`: the account the create is bound to (reconcile passes the record's account);
   * otherwise the signer's account, resolved once. Every POST is refused before sending if
   * its NIP-98 event is signed by another account, so records, retirement and the token
   * always belong to the account the gateway created for. `patchLost: false` (reconcile)
   * never PATCHes the differences onto a lost create: its settings are this device's newer ones.
   */
  async #create(
    input: CreateInput,
    opts: CallOptions,
    owner: string | undefined,
    patchLost = true,
  ): Promise<CreateResult> {
    const meta = await this.metadata(false, opts);
    const api = await this.api(opts);
    // Cancelled before anything that may prompt or change local state.
    this.#throwIfAborted(opts);
    const to = owner ?? (await this.pubkey());
    const vapidPublicKey = this.#vapidKey(input.vapidPublicKey, meta);
    const pendingKey = pendingCreateKey(api, to, input.subscription.endpoint);
    const pending = await this.store.getValue<PendingCreate>(pendingKey);
    const createId = pending?.createId ?? randomId(128);
    // Records this create replaces: snapshotted before sending, so that two creates running
    // at once never retire each other's new record.
    const stale = (await this.store.listRecords()).filter(
      (r) => r.gateway === api && r.to === to && !r.retired,
    );
    this.#throwIfAborted(opts);
    // Written after the event is signed by `to` and before the POST: `create_id` must be
    // persisted before sending, and the gateway selected because the activation push can
    // beat the create response (the Service Worker files an early code under it). A refused
    // or cancelled create writes neither.
    let committed = false;
    const commit = async () => {
      if (committed) {
        return;
      }
      if (!pending) {
        await this.store.setValue<PendingCreate>(pendingKey, {
          gateway: api,
          to,
          endpoint: input.subscription.endpoint,
          createId,
          startedAt: this.#now(),
        });
      }
      await this.store.setValue<SelectedGateway>(SELECTED_KEY, {
        api,
        origin: this.origin,
        vapidPublicKey,
      });
      committed = true;
    };

    const body: CreateBody = {
      endpoint: input.subscription.endpoint,
      keys: input.subscription.keys,
      vapid_public_key: vapidPublicKey,
      create_id: createId,
    };
    if (input.label !== undefined) {
      body.label = input.label;
    }
    if (input.expiresAt !== undefined) {
      body.expires_at = input.expiresAt;
    }
    if (input.preferences) {
      body.preferences = input.preferences;
    }
    if (input.relays) {
      body.relays = input.relays;
    }
    if (input.privateMutes !== undefined) {
      body.private_mutes = input.privateMutes;
    }
    if (input.bridgeProof) {
      body.bridge_proof = input.bridgeProof;
    }
    if (input.lists && input.lists.length > 0) {
      body.lists = input.lists;
    }

    let res: { status: number; body: CreateResponse };
    let listsDeferred = false;
    try {
      res = await this.request<CreateResponse>(
        "POST",
        `${api}/subscriptions`,
        this.#nip98(to),
        body,
        opts,
        this.#timeoutMs,
        commit,
      );
    } catch (e) {
      if (!(e instanceof NostrPushError && e.status === 413 && body.lists)) {
        throw e;
      }
      // Body too large: retry without lists, then send each list alone.
      const { lists: _omit, ...rest } = body;
      res = await this.request<CreateResponse>(
        "POST",
        `${api}/subscriptions`,
        this.#nip98(to),
        rest,
        opts,
        this.#timeoutMs,
        commit,
      );
      listsDeferred = true;
    }

    const { token, ...settingsFromResponse } = res.body;
    let settings: Settings = settingsFromResponse;
    const now = this.#now();
    await this.store.putRecord({
      gateway: api,
      sub: settings.id,
      to,
      token,
      retired: false,
      createdAt: now,
      lastRenewAt: now,
      expiresAt: settings.expires_at,
      endpoint: input.subscription.endpoint,
      vapidPublicKey,
      preferences: settings.preferences,
    });
    // Best effort from here on: a leftover pending `create_id` is only reused, and the selected
    // gateway was already written before the POST.
    try {
      await this.store.deleteValue(pendingKey);
      await this.store.setValue<SelectedGateway>(SELECTED_KEY, {
        api,
        origin: this.origin,
        vapidPublicKey,
      });
    } catch {
      // Kept as it is.
    }

    // One device, one endpoint: earlier records of this account here are stale. Retiring and
    // deleting them is best effort and never fails the create.
    const retired: RoutingRecord[] = [];
    for (const r of stale) {
      if (r.sub === settings.id) {
        continue;
      }
      try {
        const done = await this.#retire(r);
        if (done) {
          retired.push(done);
        }
      } catch {
        // Left as it is; a later create retires it.
      }
    }
    await this.#deleteStale(retired, opts);

    // From here on nothing rejects: the record holds the only working token, so a failed
    // follow-up step is reported in `incomplete` instead.
    const incomplete: CreateIncomplete[] = [];
    if (listsDeferred && input.lists) {
      for (const list of input.lists) {
        try {
          await this.updateLists(settings.id, [list], opts);
        } catch (error) {
          incomplete.push({ stage: "lists", lists: [list], error });
        }
      }
    }

    let patched = false;
    if (res.status === 200 && patchLost) {
      // Re-create: adopt stored settings; patch only our own lost, never-edited create.
      if (settings.create_id === createId && settings.generation === 1) {
        const diff = this.#diff(input, settings, meta);
        if (diff) {
          try {
            settings = await this.change(settings.id, diff, settings.generation + 1, opts);
            patched = true;
          } catch (e) {
            try {
              if (!(e instanceof NostrPushError && e.status === 409)) {
                throw e;
              }
              // Edited meanwhile: the newer settings stay.
              settings = await this.read(settings.id, opts);
            } catch (error) {
              incomplete.push({ stage: "settings", change: diff, error });
            }
          }
        }
      }
    }
    try {
      await this.resumePendingActivations(opts);
    } catch {
      // Codes are kept and retried on the next start.
    }
    return {
      settings,
      created: res.status === 201,
      patched,
      retired: retired.map((r) => r.sub),
      incomplete,
    };
  }

  #diff(input: CreateInput, stored: Settings, meta: GatewayMetadata): SettingsChange | undefined {
    const change: SettingsChange = {};
    if (input.preferences) {
      const desired = fillPreferences(input.preferences, meta.preferences);
      if (!isEqual(desired, stored.preferences)) {
        change.preferences = input.preferences;
      }
    }
    if (input.relays) {
      const desired = offeredRelays(
        fillRelays(input.relays),
        unsupportedSources(input.relays, meta),
      );
      if (!isEqual(desired, stored.relays)) {
        change.relays = input.relays;
      }
    }
    if (input.label !== undefined && input.label !== stored.label) {
      change.label = input.label;
    }
    return Object.keys(change).length > 0 ? change : undefined;
  }

  async list(opts: CallOptions = {}): Promise<Entry[]> {
    const { body } = await this.request<ListResponse>(
      "GET",
      await this.#url("/subscriptions", opts),
      this.#nip98(),
      undefined,
      opts,
    );
    return body.subscriptions;
  }

  async read(id: string, opts: CallOptions = {}): Promise<Settings> {
    const { body } = await this.request<Settings>(
      "GET",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}`, opts),
      this.#nip98(),
      undefined,
      opts,
    );
    await this.#remember(body, opts);
    return body;
  }

  /** Keeps the gateway's preferences on the local record of `settings.id`, if there is one. */
  async #remember(settings: Settings, opts: CallOptions): Promise<void> {
    let r: RoutingRecord | undefined;
    try {
      r = await this.record(settings.id, opts);
    } catch {
      return;
    }
    if (!r) {
      return;
    }
    const preferences: Preferences = settings.preferences;
    try {
      await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur ? { ...cur, preferences } : undefined,
      );
    } catch {
      // A cache only: the gateway call itself succeeded.
    }
  }

  /** PATCH with an explicit generation (stored + 1). Throws `409 generation` if stale. */
  async change(
    id: string,
    change: SettingsChange,
    generation: number,
    opts: CallOptions = {},
  ): Promise<Settings> {
    const { body } = await this.request<Settings>(
      "PATCH",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}`, opts),
      this.#nip98(),
      { ...change, generation },
      opts,
    );
    await this.#remember(body, opts);
    return body;
  }

  /**
   * Read, merge and retry: `edit` receives the current settings and returns the change
   * (or `undefined` for none). Retries on `409 generation` up to `attempts` times.
   */
  async modify(
    id: string,
    edit: (current: Settings) => SettingsChange | undefined,
    attempts = 3,
    opts: CallOptions = {},
  ): Promise<Settings> {
    let current = await this.read(id, opts);
    for (let i = 0; ; i++) {
      const change = edit(current);
      if (!change) {
        return current;
      }
      try {
        return await this.change(id, change, current.generation + 1, opts);
      } catch (e) {
        if (!(e instanceof NostrPushError && e.code === "generation") || i + 1 >= attempts) {
          throw e;
        }
        current = await this.read(id, opts);
      }
    }
  }

  /** Bearer `POST /lists`: no signer prompt (after follow or mute changes). */
  async updateLists(id: string, lists: NostrEvent[], opts: CallOptions = {}): Promise<void> {
    await this.request(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/lists`, opts),
      await this.#bearer(id, opts),
      { lists },
      opts,
    );
  }

  /**
   * Renew the account's current subscription. Never renews a retired record.
   */
  async renew(id: string, expiresAt?: number, opts: CallOptions = {}): Promise<number> {
    const r = await this.record(id, opts);
    if (!r || r.retired) {
      throw new Error("only the current subscription is renewed");
    }
    const { body } = await this.request<RenewResponse>(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/renew`, opts),
      { type: "bearer", token: r.token },
      expiresAt === undefined ? {} : { expires_at: expiresAt },
      opts,
    );
    const at = this.#now();
    await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur && !cur.retired && cur.token === r.token
        ? { ...cur, expiresAt: body.expires_at, lastRenewAt: at }
        : undefined,
    );
    return body.expires_at;
  }

  /**
   * `PUT /endpoint`: bearer first; a `401 origin_change_requires_nip98` (or `auth: "nip98"`)
   * signs with NIP-98 instead. A `409 endpoint_exists` throws `EndpointExistsError` (see
   * there): the replaced subscription is dropped only when this device holds a current
   * record of the other one.
   */
  async replaceEndpoint(
    id: string,
    subscription: PushSubscriptionJson,
    opts: {
      vapidPublicKey?: string;
      bridgeProof?: BridgeProof;
      auth?: "bearer" | "nip98";
    } & CallOptions = {},
  ): Promise<ReplaceEndpointResponse> {
    const meta = await this.metadata(false, opts);
    const url = await this.#url(`/subscriptions/${encodeURIComponent(id)}/endpoint`, opts);
    const vapidPublicKey = this.#vapidKey(opts.vapidPublicKey, meta);
    const body: ReplaceEndpointBody = {
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      vapid_public_key: vapidPublicKey,
      ...(opts.bridgeProof ? { bridge_proof: opts.bridgeProof } : {}),
    };
    const r = await this.record(id, opts);
    let res: { body: ReplaceEndpointResponse };
    try {
      if (opts.auth === "nip98") {
        res = await this.request("PUT", url, this.#nip98(), body, opts);
      } else {
        try {
          res = await this.request("PUT", url, await this.#bearer(id, opts), body, opts);
        } catch (e) {
          if (!(e instanceof NostrPushError && e.code === "origin_change_requires_nip98")) {
            throw e;
          }
          res = await this.request("PUT", url, this.#nip98(), body, opts);
        }
      }
    } catch (e) {
      if (e instanceof NostrPushError && e.status === 409 && e.code === "endpoint_exists") {
        throw new EndpointExistsError(
          e,
          await this.#endpointExists(r, e.body?.id, body, subscription.endpoint, opts),
        );
      }
      throw e;
    }
    if (r) {
      await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur
          ? {
              ...cur,
              expiresAt: res.body.expires_at,
              endpointNeedsUpdate: false,
              endpoint: subscription.endpoint,
              vapidPublicKey,
            }
          : undefined,
      );
    }
    return res.body;
  }

  /**
   * `endpoint_exists` for record `r`: drop it (DELETE with its own token, else retire it) only
   * when this device holds a current record of `existingId` for the same account AND that
   * subscription takes the same new endpoint with its own token (bearer `PUT /endpoint`
   * answered 200), so it is known to be live. Otherwise keep `r` flagged for a re-create.
   * Returns whether it was dropped.
   */
  async #endpointExists(
    r: RoutingRecord | undefined,
    existingId: string | undefined,
    body: ReplaceEndpointBody,
    endpoint: string,
    opts: CallOptions,
  ): Promise<boolean> {
    if (!r || r.retired) {
      return false;
    }
    const peer =
      existingId === undefined
        ? undefined
        : await this.store.getRecord(r.gateway, existingId, r.to);
    let peerLive = false;
    if (peer && !peer.retired) {
      try {
        const res = await this.request<ReplaceEndpointResponse>(
          "PUT",
          `${peer.gateway}/subscriptions/${encodeURIComponent(peer.sub)}/endpoint`,
          { type: "bearer", token: peer.token },
          body,
          opts,
        );
        peerLive = res.status === 200;
        if (peerLive) {
          await this.store.updateRecord(peer.gateway, peer.sub, peer.to, (cur) =>
            cur && !cur.retired && cur.token === peer.token
              ? {
                  ...cur,
                  expiresAt: res.body.expires_at,
                  endpointNeedsUpdate: false,
                  endpoint,
                  vapidPublicKey: body.vapid_public_key,
                }
              : undefined,
          );
        }
      } catch {
        // Expired, deleted or unreachable: not proven able to take over.
      }
    }
    if (!peerLive) {
      await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur && !cur.retired ? { ...cur, endpointNeedsUpdate: true } : undefined,
      );
      return false;
    }
    const retired = await this.#retire(r);
    if (!retired) {
      return false;
    }
    await this.#deleteStale([retired], opts);
    return true;
  }

  /**
   * Delete. With a local record (of any account) the record's bearer token is used and a
   * `404` means the subscription no longer exists (`"not_found"`); the local record is removed
   * either way. Without a record, or with `auth: "nip98"`, the active signer signs, and a `404`
   * throws: it cannot tell "already gone" from "not this account's".
   */
  async remove(
    id: string,
    opts: { auth?: "bearer" | "nip98" } & CallOptions = {},
  ): Promise<"deleted" | "not_found"> {
    const url = await this.#url(`/subscriptions/${encodeURIComponent(id)}`, opts);
    const r = await this.record(id, opts);
    const bearer = r !== undefined && opts.auth !== "nip98";
    let outcome: "deleted" | "not_found" = "deleted";
    try {
      await this.request(
        "DELETE",
        url,
        bearer ? { type: "bearer", token: r.token } : this.#nip98(),
        undefined,
        opts,
      );
    } catch (e) {
      if (!(bearer && e instanceof NostrPushError && e.status === 404)) {
        throw e;
      }
      outcome = "not_found";
    }
    if (r) {
      await this.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    return outcome;
  }

  async activate(id: string, code: string, opts: CallOptions = {}): Promise<void> {
    await this.request(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/activate`, opts),
      await this.#bearer(id, opts),
      { code },
      opts,
    );
  }

  async test(id: string, opts: CallOptions = {}): Promise<void> {
    await this.request(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/test`, opts),
      await this.#bearer(id, opts),
      undefined,
      opts,
    );
  }

  /** Send only the ids of the user's own self-addressed DM copies; publish after this returns. */
  async suppress(id: string, ids: string[], opts: CallOptions = {}): Promise<void> {
    await this.request(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/suppress`, opts),
      await this.#bearer(id, opts),
      { ids },
      opts,
    );
  }

  async rotateToken(id: string, opts: CallOptions = {}): Promise<void> {
    const r = await this.record(id, opts);
    if (!r) {
      throw new Error("no local token for this subscription");
    }
    const { body } = await this.request<TokenResponse>(
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/token`, opts),
      { type: "bearer", token: r.token },
      undefined,
      opts,
    );
    // The old token is dead now; keep every other field as currently stored.
    await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur ? { ...cur, token: body.token } : undefined,
    );
  }

  async diagnostics(
    id: string,
    opts: { auth?: "bearer" | "nip98" } & CallOptions = {},
  ): Promise<Diagnostics> {
    const auth = opts.auth === "nip98" ? this.#nip98() : await this.#bearer(id, opts);
    const { body } = await this.request<Diagnostics>(
      "GET",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/relays`, opts),
      auth,
      undefined,
      opts,
    );
    return body;
  }

  /** Posts activation codes that arrived before their create response; drops stale ones. */
  async resumePendingActivations(opts: CallOptions = {}): Promise<void> {
    const api = await this.api(opts);
    const pending = await this.store.listValues<PendingActivation>(`activation\n${api}\n`);
    for (const { key, value } of pending) {
      if (value.gateway !== api) {
        continue;
      }
      if (this.#now() - value.receivedAt > this.#activationTtl) {
        await this.store.deleteValue(key);
        continue;
      }
      const r = await this.store.getRecord(api, value.sub, value.to);
      if (!r) {
        continue;
      }
      try {
        await this.request(
          "POST",
          `${api}/subscriptions/${encodeURIComponent(value.sub)}/activate`,
          { type: "bearer", token: r.token },
          { code: value.code },
          opts,
        );
        await this.store.deleteValue(key);
      } catch {
        // Kept until it expires; retried on the next start.
      }
    }
  }

  /**
   * Start-up upkeep in one call: post early activation codes, renew this account's current
   * subscriptions older than `renewAfterSeconds`, and, when `subscription` is given, repair
   * endpoints the Service Worker could not replace (`endpointNeedsUpdate`, NIP-98 allowed
   * here) and record the endpoint on a 0.1.0 record that lacks it (only when it is the
   * account's single current record here). Retired subscriptions are never renewed (see
   * `retryRetiredDeletes` for those).
   *
   * A repair answered `409 endpoint_exists` is not a failure: the stale subscription is either
   * dropped (`removed`), or, when the other one is unknown here, `create()` is called with
   * `subscription` (the gateway answers with the other id and a token, and the create retires
   * the stale record); only if that create fails is it listed in `failures`. The re-create
   * carries the stale record's last known preferences (only those: relays, label and lists
   * are the gateway's) and reports what happened to them in `recreated`.
   */
  async reconcile(opts: ReconcileOptions = {}): Promise<ReconcileResult> {
    const out: ReconcileResult = {
      renewed: [],
      repaired: [],
      failed: [],
      failures: [],
      removed: [],
      recreated: [],
    };
    const call: CallOptions = opts.signal ? { signal: opts.signal } : {};
    await this.resumePendingActivations(call);
    const api = await this.api(call);
    const to = opts.pubkey ?? (await this.pubkey());
    const after = opts.renewAfterSeconds ?? 86400;
    // Newest first, as the Service Worker does: the record the user set up last keeps the
    // endpoint, and an older one meets endpoint_exists.
    const records = (await this.store.listRecords())
      .filter((r) => r.gateway === api && r.to === to && !r.retired)
      .sort((a, b) => b.createdAt - a.createdAt);
    const fail = (id: string, stage: ReconcileFailure["stage"], error: unknown) => {
      out.failures.push({
        id,
        stage,
        ...(error instanceof NostrPushError ? { status: error.status } : {}),
        ...(error instanceof NostrPushError && error.code !== undefined
          ? { code: error.code }
          : {}),
        error,
      });
      out.failed.push(id);
    };
    if (opts.subscription && records.length === 1) {
      await this.#backfill(records[0] as RoutingRecord, opts.subscription, opts.vapidPublicKey);
    }
    for (const snapshot of records) {
      // A re-create earlier in this loop may have retired or deleted this record. A failed read
      // is this record's failure; the others are still reconciled.
      let r: RoutingRecord | undefined;
      try {
        r = await this.store.getRecord(snapshot.gateway, snapshot.sub, snapshot.to);
      } catch (e) {
        fail(
          snapshot.sub,
          snapshot.endpointNeedsUpdate && opts.subscription ? "repair" : "renew",
          e,
        );
        continue;
      }
      if (!r || r.retired) {
        continue;
      }
      if (r.endpointNeedsUpdate && opts.subscription) {
        try {
          await this.replaceEndpoint(r.sub, opts.subscription, {
            ...call,
            ...(opts.vapidPublicKey ? { vapidPublicKey: opts.vapidPublicKey } : {}),
          });
          out.repaired.push(r.sub);
        } catch (e) {
          if (!(e instanceof EndpointExistsError)) {
            fail(r.sub, "repair", e);
            continue;
          }
          if (e.removed) {
            out.removed.push(r.sub);
            continue;
          }
          const endpointExists = (error: unknown) =>
            out.failures.push({
              id: r.sub,
              stage: "repair",
              status: e.status,
              code: "endpoint_exists",
              error,
            });
          // A create registers the signing account: never another account's endpoint. Checked
          // here without signing, and again on the signed event (bound to `r.to`).
          let signerPubkey: string;
          try {
            signerPubkey = await this.pubkey();
          } catch (pe) {
            endpointExists(pe);
            continue;
          }
          if (signerPubkey !== r.to) {
            endpointExists(
              new Error("the signer is another account than this record's; not re-created"),
            );
            continue;
          }
          // A pending create for this endpoint may be this device's own later create whose
          // response was lost (or only a POST that failed): decided from the answer below.
          // Unreadable: not re-created without knowing it, and the other records go on.
          let pending: PendingCreate | undefined;
          try {
            pending = await this.store.getValue<PendingCreate>(
              pendingCreateKey(r.gateway, r.to, opts.subscription.endpoint),
            );
          } catch (se) {
            endpointExists(se);
            continue;
          }
          const carry = r.preferences;
          const recreate = (preferences: Preferences | undefined) =>
            this.#create(
              {
                subscription: opts.subscription as PushSubscriptionJson,
                ...(opts.vapidPublicKey ? { vapidPublicKey: opts.vapidPublicKey } : {}),
                ...(preferences ? { preferences } : {}),
              },
              call,
              r.to,
              false,
            );
          let created: CreateResult;
          let refused: unknown;
          try {
            try {
              created = await recreate(carry);
            } catch (ce) {
              // The gateway validates the body before it looks for the existing subscription:
              // preferences it no longer accepts must not block the repair.
              if (!(carry && ce instanceof NostrPushError && isPreferenceRefusal(ce))) {
                throw ce;
              }
              refused = ce;
              created = await recreate(undefined);
            }
          } catch (ce) {
            // Reported as the endpoint_exists it is; the create's own error is `error`.
            endpointExists(ce);
            continue;
          }
          out.repaired.push(created.settings.id);
          for (const id of created.retired) {
            if (!out.removed.includes(id)) {
              out.removed.push(id);
            }
          }
          out.recreated.push(
            await this.#carryPreferences(
              r,
              created,
              // The gateway adopted the very create whose response was lost.
              !created.created &&
                pending !== undefined &&
                created.settings.create_id === pending.createId,
              refused,
              call,
            ),
          );
          continue;
        }
      }
      if (this.#now() - (r.lastRenewAt ?? r.createdAt) >= after) {
        try {
          await this.renew(r.sub, undefined, call);
          out.renewed.push(r.sub);
        } catch (e) {
          fail(r.sub, "renew", e);
        }
      }
    }
    return out;
  }

  /**
   * After reconcile's re-create of `r`: puts `r`'s last known preferences on the subscription
   * that now holds the endpoint. A `200` re-create keeps the adopted subscription's stored
   * settings and ignores the body, so they are PATCHed (one NIP-98 signature) when they differ,
   * unless the adopted settings are newer (see `ReconcileRecreate.preferences`). Never throws.
   */
  async #carryPreferences(
    r: RoutingRecord,
    created: CreateResult,
    lostCreate: boolean,
    refused: unknown,
    opts: CallOptions,
  ): Promise<ReconcileRecreate> {
    const base = { from: r.sub, id: created.settings.id };
    const wanted = r.preferences;
    if (!wanted) {
      return { ...base, settings: created.settings, preferences: "none" };
    }
    const failed = (settings: Settings, error: unknown): ReconcileRecreate => ({
      ...base,
      settings,
      preferences: "failed",
      wanted,
      error,
    });
    if (refused !== undefined) {
      return failed(created.settings, refused);
    }
    try {
      const meta = await this.metadata(false, opts);
      const desired = fillPreferences(wanted, meta.preferences);
      if (isEqual(desired, created.settings.preferences)) {
        return { ...base, settings: created.settings, preferences: "applied" };
      }
      if (lostCreate || created.settings.generation > 1) {
        return { ...base, settings: created.settings, preferences: "kept", wanted };
      }
      try {
        // The create response is current: PATCH it directly (no read, no extra signature).
        const settings = await this.change(
          created.settings.id,
          { preferences: wanted },
          created.settings.generation + 1,
          opts,
        );
        return { ...base, settings, preferences: "applied" };
      } catch (e) {
        if (!(e instanceof NostrPushError && e.code === "generation")) {
          throw e;
        }
        // Edited meanwhile: those settings are newer.
        return {
          ...base,
          settings: await this.read(created.settings.id, opts),
          preferences: "kept",
          wanted,
        };
      }
    } catch (error) {
      return failed(created.settings, error);
    }
  }

  /** Records the endpoint and VAPID key on a 0.1.0 record that has none. */
  async #backfill(
    r: RoutingRecord,
    subscription: PushSubscriptionJson,
    explicitKey: string | undefined,
  ): Promise<void> {
    if (r.endpoint !== undefined || r.endpointNeedsUpdate) {
      return;
    }
    const selected = await this.store.getValue<SelectedGateway>(SELECTED_KEY);
    const key = explicitKey ?? (selected?.api === r.gateway ? selected.vapidPublicKey : undefined);
    const vapidPublicKey = key === undefined ? undefined : canonicalBase64url(key);
    await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur && !cur.retired && cur.endpoint === undefined && cur.token === r.token
        ? {
            ...cur,
            endpoint: subscription.endpoint,
            ...(vapidPublicKey !== undefined ? { vapidPublicKey } : {}),
          }
        : undefined,
    );
  }
}
