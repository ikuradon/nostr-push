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
import { NostrPushError, UnsupportedGatewayError } from "./errors.ts";
import { type Auth, request } from "./http.ts";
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

export interface CreateResult {
  settings: Settings;
  /** `true` for `201`, `false` for a `200` re-create (stored settings adopted). */
  created: boolean;
  /** An automatic PATCH of a lost create's differences was applied. */
  patched: boolean;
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
}

const isEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export class NostrPushClient {
  readonly origin: string;
  readonly store: RecordStore;
  readonly signer: Nip07Signer;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #activationTtl: number;
  #metadata: GatewayMetadata | undefined;

  constructor(opts: NostrPushClientOptions) {
    this.origin = gatewayOrigin(opts.gateway);
    this.store = opts.store;
    this.signer = opts.signer ?? windowNostrSigner();
    this.#fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#activationTtl = opts.activationTtlSeconds ?? 600;
  }

  /** Reads `/.well-known/nostr-push.json` (re-read on start; cached otherwise). */
  async metadata(refresh = false): Promise<GatewayMetadata> {
    if (this.#metadata && !refresh) {
      return this.#metadata;
    }
    const { body } = await request<GatewayMetadata>(
      this.#fetch,
      "GET",
      `${this.origin}${WELL_KNOWN_PATH}`,
      { type: "none" },
    );
    if (!body || body.version !== WIRE_VERSION) {
      throw new UnsupportedGatewayError(body?.version);
    }
    this.#metadata = body;
    return body;
  }

  async api(): Promise<string> {
    return (await this.metadata()).api.replace(/\/$/, "");
  }

  pubkey(): Promise<string> {
    return this.signer.getPublicKey();
  }

  async #url(path: string): Promise<string> {
    return `${await this.api()}${path}`;
  }

  #nip98(): Auth {
    return { type: "nip98", signer: this.signer };
  }

  /** The local routing record for a subscription of the signer's account. */
  async record(id: string): Promise<RoutingRecord | undefined> {
    return this.store.getRecord(await this.api(), id, await this.pubkey());
  }

  async #bearer(id: string): Promise<Auth> {
    const r = await this.record(id);
    if (!r) {
      throw new Error("no local token for this subscription");
    }
    return { type: "bearer", token: r.token };
  }

  /**
   * Create (or re-create) a subscription. `create_id` is persisted before sending and reused
   * when a previous create for the same endpoint never returned.
   */
  async create(input: CreateInput): Promise<CreateResult> {
    const meta = await this.metadata();
    const api = await this.api();
    const to = await this.pubkey();
    const pendingKey = pendingCreateKey(api, to, input.subscription.endpoint);
    const pending = await this.store.getValue<PendingCreate>(pendingKey);
    const createId = pending?.createId ?? randomId(128);
    if (!pending) {
      await this.store.setValue<PendingCreate>(pendingKey, {
        gateway: api,
        to,
        endpoint: input.subscription.endpoint,
        createId,
        startedAt: this.#now(),
      });
    }
    // Select the gateway before sending: the activation push can beat the create response,
    // and the Service Worker files an early code under the selected gateway.
    await this.store.setValue<SelectedGateway>(SELECTED_KEY, {
      api,
      origin: this.origin,
      vapidPublicKey: input.vapidPublicKey ?? meta.vapid_public_key,
    });

    const body: CreateBody = {
      endpoint: input.subscription.endpoint,
      keys: input.subscription.keys,
      vapid_public_key: input.vapidPublicKey ?? meta.vapid_public_key,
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
      res = await request<CreateResponse>(
        this.#fetch,
        "POST",
        `${api}/subscriptions`,
        this.#nip98(),
        body,
      );
    } catch (e) {
      if (!(e instanceof NostrPushError && e.status === 413 && body.lists)) {
        throw e;
      }
      // Body too large: retry without lists, then send each list alone.
      const { lists: _omit, ...rest } = body;
      res = await request<CreateResponse>(
        this.#fetch,
        "POST",
        `${api}/subscriptions`,
        this.#nip98(),
        rest,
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
    });
    await this.store.deleteValue(pendingKey);
    await this.store.setValue<SelectedGateway>(SELECTED_KEY, {
      api,
      origin: this.origin,
      vapidPublicKey: body.vapid_public_key,
    });

    if (listsDeferred && input.lists) {
      for (const list of input.lists) {
        await this.updateLists(settings.id, [list]);
      }
    }

    let patched = false;
    if (res.status === 200) {
      // Re-create: adopt stored settings; patch only our own lost, never-edited create.
      if (settings.create_id === createId && settings.generation === 1) {
        const diff = this.#diff(input, settings, meta);
        if (diff) {
          try {
            settings = await this.change(settings.id, diff, settings.generation + 1);
            patched = true;
          } catch (e) {
            if (!(e instanceof NostrPushError && e.status === 409)) {
              throw e;
            }
            settings = await this.read(settings.id);
          }
        }
      }
    }
    await this.resumePendingActivations();
    return { settings, created: res.status === 201, patched };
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

  async list(): Promise<Entry[]> {
    const { body } = await request<ListResponse>(
      this.#fetch,
      "GET",
      await this.#url("/subscriptions"),
      this.#nip98(),
    );
    return body.subscriptions;
  }

  async read(id: string): Promise<Settings> {
    const { body } = await request<Settings>(
      this.#fetch,
      "GET",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}`),
      this.#nip98(),
    );
    return body;
  }

  /** PATCH with an explicit generation (stored + 1). Throws `409 generation` if stale. */
  async change(id: string, change: SettingsChange, generation: number): Promise<Settings> {
    const { body } = await request<Settings>(
      this.#fetch,
      "PATCH",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}`),
      this.#nip98(),
      { ...change, generation },
    );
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
  ): Promise<Settings> {
    let current = await this.read(id);
    for (let i = 0; ; i++) {
      const change = edit(current);
      if (!change) {
        return current;
      }
      try {
        return await this.change(id, change, current.generation + 1);
      } catch (e) {
        if (!(e instanceof NostrPushError && e.code === "generation") || i + 1 >= attempts) {
          throw e;
        }
        current = await this.read(id);
      }
    }
  }

  /** Bearer `POST /lists`: no signer prompt (after follow or mute changes). */
  async updateLists(id: string, lists: NostrEvent[]): Promise<void> {
    await request(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/lists`),
      await this.#bearer(id),
      { lists },
    );
  }

  /**
   * Renew the account's current subscription. Never renews a retired record.
   */
  async renew(id: string, expiresAt?: number): Promise<number> {
    const r = await this.record(id);
    if (!r || r.retired) {
      throw new Error("only the current subscription is renewed");
    }
    const { body } = await request<RenewResponse>(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/renew`),
      { type: "bearer", token: r.token },
      expiresAt === undefined ? {} : { expires_at: expiresAt },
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
   * signs with NIP-98 instead.
   */
  async replaceEndpoint(
    id: string,
    subscription: PushSubscriptionJson,
    opts: { vapidPublicKey?: string; bridgeProof?: BridgeProof; auth?: "bearer" | "nip98" } = {},
  ): Promise<ReplaceEndpointResponse> {
    const meta = await this.metadata();
    const url = await this.#url(`/subscriptions/${encodeURIComponent(id)}/endpoint`);
    const body = {
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      vapid_public_key: opts.vapidPublicKey ?? meta.vapid_public_key,
      ...(opts.bridgeProof ? { bridge_proof: opts.bridgeProof } : {}),
    };
    let res: { body: ReplaceEndpointResponse };
    if (opts.auth === "nip98") {
      res = await request(this.#fetch, "PUT", url, this.#nip98(), body);
    } else {
      try {
        res = await request(this.#fetch, "PUT", url, await this.#bearer(id), body);
      } catch (e) {
        if (!(e instanceof NostrPushError && e.code === "origin_change_requires_nip98")) {
          throw e;
        }
        res = await request(this.#fetch, "PUT", url, this.#nip98(), body);
      }
    }
    const r = await this.record(id);
    if (r) {
      await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur ? { ...cur, expiresAt: res.body.expires_at, endpointNeedsUpdate: false } : undefined,
      );
    }
    return res.body;
  }

  /** Delete; `204` and a repeat `404` both mean done. Removes the local record. */
  async remove(id: string, opts: { auth?: "bearer" | "nip98" } = {}): Promise<void> {
    const url = await this.#url(`/subscriptions/${encodeURIComponent(id)}`);
    const r = await this.record(id);
    const auth: Auth =
      opts.auth === "nip98" || !r ? this.#nip98() : { type: "bearer", token: r.token };
    try {
      await request(this.#fetch, "DELETE", url, auth);
    } catch (e) {
      if (!(e instanceof NostrPushError && e.status === 404)) {
        throw e;
      }
    }
    if (r) {
      await this.store.deleteRecord(r.gateway, r.sub, r.to);
    }
  }

  async activate(id: string, code: string): Promise<void> {
    await request(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/activate`),
      await this.#bearer(id),
      { code },
    );
  }

  async test(id: string): Promise<void> {
    await request(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/test`),
      await this.#bearer(id),
    );
  }

  /** Send only the ids of the user's own self-addressed DM copies; publish after this returns. */
  async suppress(id: string, ids: string[]): Promise<void> {
    await request(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/suppress`),
      await this.#bearer(id),
      { ids },
    );
  }

  async rotateToken(id: string): Promise<void> {
    const r = await this.record(id);
    if (!r) {
      throw new Error("no local token for this subscription");
    }
    const { body } = await request<TokenResponse>(
      this.#fetch,
      "POST",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/token`),
      { type: "bearer", token: r.token },
    );
    // The old token is dead now; keep every other field as currently stored.
    await this.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur ? { ...cur, token: body.token } : undefined,
    );
  }

  async diagnostics(id: string, opts: { auth?: "bearer" | "nip98" } = {}): Promise<Diagnostics> {
    const auth = opts.auth === "nip98" ? this.#nip98() : await this.#bearer(id);
    const { body } = await request<Diagnostics>(
      this.#fetch,
      "GET",
      await this.#url(`/subscriptions/${encodeURIComponent(id)}/relays`),
      auth,
    );
    return body;
  }

  /** Posts activation codes that arrived before their create response; drops stale ones. */
  async resumePendingActivations(): Promise<void> {
    const api = await this.api();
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
        await request(
          this.#fetch,
          "POST",
          `${api}/subscriptions/${encodeURIComponent(value.sub)}/activate`,
          { type: "bearer", token: r.token },
          { code: value.code },
        );
        await this.store.deleteValue(key);
      } catch {
        // Kept until it expires; retried on the next start.
      }
    }
  }

  /**
   * Start-up upkeep in one call: post early activation codes, renew this account's current
   * subscriptions older than `renewAfterSeconds`, and repair endpoints the Service Worker could
   * not replace (`endpointNeedsUpdate`, NIP-98 allowed here) when `subscription` is given.
   * Retired subscriptions are never renewed (see `retryRetiredDeletes` for those).
   */
  async reconcile(
    opts: { subscription?: PushSubscriptionJson; renewAfterSeconds?: number } = {},
  ): Promise<{ renewed: string[]; repaired: string[]; failed: string[] }> {
    const out = { renewed: [] as string[], repaired: [] as string[], failed: [] as string[] };
    await this.resumePendingActivations();
    const api = await this.api();
    const to = await this.pubkey();
    const after = opts.renewAfterSeconds ?? 86400;
    const records = (await this.store.listRecords()).filter(
      (r) => r.gateway === api && r.to === to && !r.retired,
    );
    for (const r of records) {
      try {
        if (r.endpointNeedsUpdate && opts.subscription) {
          await this.replaceEndpoint(r.sub, opts.subscription);
          out.repaired.push(r.sub);
        }
        if (this.#now() - (r.lastRenewAt ?? r.createdAt) >= after) {
          await this.renew(r.sub);
          out.renewed.push(r.sub);
        }
      } catch {
        out.failed.push(r.sub);
      }
    }
    return out;
  }
}
