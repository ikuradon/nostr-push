/** The NIP-WP operation table, well-known metadata, NIP-9A callbacks, health and metrics. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AuthorsBody,
  activateSchema,
  activationPayload,
  answerChallenge,
  authorsSchema,
  type BridgeProof,
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  type ChangeBody,
  type CreateBody,
  changeSchema,
  checkPreferences,
  createSchema,
  type Diagnostics,
  dropLegacyOff,
  type Entry,
  endpointOrigin,
  fillPreferences,
  fillRelays,
  formatErrors,
  type GatewayMetadata,
  type JsonSchema,
  LIST_KINDS,
  type ListsBody,
  listsSchema,
  matchPushOrigin,
  type Nip9aRelay,
  type NostrEvent,
  normalizeRelayUrl,
  offeredRelays,
  type RelaysInput,
  type RenewBody,
  type ReplaceEndpointBody,
  randomId,
  renewSchema,
  replaceEndpointSchema,
  type Settings,
  type SourceName,
  type SuppressBody,
  sameEndpointOrigin,
  sameRelay,
  suppressSchema,
  testPayload,
  unsupportedSources,
  validate,
  verifyEvent,
  verifyNip98,
  WELL_KNOWN_PATH,
} from "@nostr-push/protocol";
import { atHost, type BridgeVerifier, isUnlisted, type OpenActivations } from "../bridge.ts";
import type { Callbacks } from "../callbacks.ts";
import type { GatewayConfig } from "../config.ts";
import type { CallbackRow, Store, SubscriptionRow } from "../db.ts";
import { CALLBACK_RATE, type Inbox, MAX_CALLBACK_BODY } from "../inbox.ts";
import { endpointHost, type Logger } from "../log.ts";
import { foldWords, MAX_MUTED_WORD } from "../mutes.ts";
import { checkUrl, EndpointRefused } from "../net.ts";
import { categoriesOf } from "../opt-in.ts";
import { type PrivateMuteCache, readPrivateMutes } from "../private-mutes.ts";
import { ApiError, badRequest, notFound, tooLarge } from "./errors.ts";
import { operatorPage } from "./page.ts";
import {
  type Admission,
  clientKey,
  declaredBytes,
  type Request,
  type Response,
  Router,
  rateLimiter,
} from "./server.ts";

export interface ApiContext {
  config: GatewayConfig;
  store: Store;
  logger: Logger;
  bridge: BridgeVerifier;
  /** What waits for an activation at bridges nobody listed. */
  activations: OpenActivations;
  callbacks: Callbacks;
  inbox: Inbox;
  now(): number;
  metadata(): GatewayMetadata;
  /** Decrypted private mutes (a cleared payload is dropped at once). */
  privateMutes?: PrivateMuteCache;
  /** Subscription created, changed, revived or activated: refresh relay REQs. */
  onChanged(sub: SubscriptionRow): void;
  /** Subscription deleted: drop REQs. */
  onRemoved(id: string): void;
  /** Lease, token or endpoint changed: refresh the watchers' copy without re-REQ. */
  onRefreshed(sub: SubscriptionRow): void;
  /** Newer lists of a subscription were stored: they may name other relays. */
  onLists(id: string): void;
  /** A subscription named other people for `post`. */
  onAuthors(id: string): void;
  /** The user tapped "Send a test notification": they are there, and so may their signer be. */
  onTest(sub: SubscriptionRow): void;
  /** Queue a control push (activation or test). */
  enqueueControl(sub: SubscriptionRow, payload: object): void;
  diagnostics(sub: SubscriptionRow): Diagnostics;
  health(): { ok: boolean; detail: Record<string, unknown> };
  metricsText(): string;
}

const NIP98_REMEMBER_SECONDS = 600;
const TEST_INTERVAL_SECONDS = 60;
/** Lists of authors that one subscription can set in a minute: somebody taps through some profiles. */
const AUTHORS_PER_MINUTE = 10;

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const newToken = (): string => base64urlEncode(randomBytes(32));

const parse = <T>(schema: JsonSchema, body: string | undefined): T => {
  let v: unknown;
  try {
    v = body === undefined || body === "" ? {} : JSON.parse(body);
  } catch {
    throw badRequest("malformed JSON");
  }
  const r = validate<T>(schema, v);
  if (!r.ok) {
    throw badRequest(formatErrors(r.errors));
  }
  return r.value;
};

/** Who signed a request (NIP-98), once for each signature. */
export const signerOf = async (req: Request, store: Store, now: number): Promise<string> => {
  const res = await verifyNip98(req.headers.authorization, {
    url: req.url,
    method: req.method,
    // The exact bytes received, never a re-encoding of the decoded text.
    body: req.rawBody,
    now,
    checkAndRemember: (id) => store.checkAndRememberNip98(id, now + NIP98_REMEMBER_SECONDS),
  });
  if (!res.ok) {
    throw new ApiError(401, "auth", `NIP-98 ${res.reason}`, { time: now });
  }
  return res.pubkey;
};

export const buildRouter = (ctx: ApiContext): Router => {
  const { config, store, callbacks } = ctx;
  const api = config.apiPath;
  const r = new Router();

  const nip98 = async (req: Request): Promise<string> => {
    const pubkey = await signerOf(req, store, ctx.now());
    if (config.owner !== undefined) {
      // Nobody else has anything here, and nobody learns from a 404 what there is.
      checkAccess(pubkey);
    }
    return pubkey;
  };

  /** A live (not expired) subscription or 404. */
  const live = (id: string | undefined): SubscriptionRow => {
    const sub = id ? store.getSubscription(id) : undefined;
    if (!sub || sub.expires_at <= ctx.now()) {
      throw notFound();
    }
    return sub;
  };

  const bearerToken = (req: Request): string | undefined => {
    const h = req.headers.authorization;
    return h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
  };

  const checkBearer = (sub: SubscriptionRow, token: string): void => {
    const a = Buffer.from(hashToken(token), "hex");
    const b = Buffer.from(sub.token_hash, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new ApiError(401, "invalid_token", "bearer token invalid");
    }
  };

  const bearer = (req: Request): SubscriptionRow => {
    const sub = live(req.params.id);
    const token = bearerToken(req);
    if (!token) {
      throw new ApiError(401, "invalid_token", "bearer token required");
    }
    checkBearer(sub, token);
    return sub;
  };

  const owned = async (req: Request): Promise<SubscriptionRow> => {
    const pubkey = await nip98(req);
    const sub = live(req.params.id);
    if (sub.pubkey !== pubkey) {
      throw notFound();
    }
    return sub;
  };

  const bearerOrNip98 = async (req: Request): Promise<SubscriptionRow> =>
    bearerToken(req) !== undefined ? bearer(req) : owned(req);

  const checkAccess = (pubkey: string): void => {
    if (config.access === "closed" && !config.approvedPubkeys.has(pubkey)) {
      throw new ApiError(403, "closed", "not approved on this gateway");
    }
  };

  const checkVapid = (key: string): string => {
    let bytes: Uint8Array;
    try {
      bytes = base64urlDecode(key);
    } catch {
      throw new ApiError(400, "vapid_key", "vapid_public_key unknown");
    }
    if (!bytesEqual(bytes, base64urlDecode(config.vapid.publicKey))) {
      throw new ApiError(400, "vapid_key", "vapid_public_key unknown");
    }
    return config.vapid.publicKey;
  };

  const checkKeys = (keys: { p256dh: string; auth: string }) => {
    try {
      const p = base64urlDecode(keys.p256dh);
      const a = base64urlDecode(keys.auth);
      if (p.length !== 65 || p[0] !== 4 || a.length !== 16) {
        throw new Error("bad key");
      }
      return { p256dh: base64urlEncode(p), auth: base64urlEncode(a) };
    } catch {
      throw badRequest("invalid keys");
    }
  };

  /**
   * Endpoint rules, push_origins and bridge proof. Returns whether activation is needed, and
   * whether a proof was asked for and held.
   */
  const checkEndpoint = async (
    client: string,
    endpoint: string,
    recipient: string,
    vapidKey: string,
    p256dh: string,
    proof: BridgeProof | undefined,
  ): Promise<{ activation: boolean; proven: boolean }> => {
    try {
      checkUrl(endpoint, { allowInsecure: config.allowInsecureEndpoints });
    } catch (e) {
      throw new ApiError(422, "endpoint", e instanceof EndpointRefused ? e.message : "refused");
    }
    const entry = matchPushOrigin(endpoint, config.pushOrigins ?? []);
    // Without the default port anybody could have the gateway knock at the ports of others.
    const bridge =
      !entry &&
      config.acceptBridges &&
      proof !== undefined &&
      (new URL(endpoint).port === "" || config.allowInsecureEndpoints);
    if (!entry && (atHost(endpoint, config.refusedHosts) || (config.pushOrigins && !bridge))) {
      throw new ApiError(422, "endpoint", "endpoint origin refused");
    }
    const proven = bridge || entry?.proof === true;
    if (proven) {
      const res = await ctx.bridge.check(
        proof,
        { endpoint, vapidPublicKey: vapidKey, recipient, p256dh },
        bridge ? client : undefined,
      );
      if (!res.ok) {
        throw res.status === 503
          ? new ApiError(
              503,
              "bridge_unavailable",
              "bridge key document unreachable",
              {},
              res.retryAfter,
            )
          : new ApiError(422, "bridge_proof", "bridge proof missing or invalid");
      }
    }
    return { activation: !entry, proven };
  };

  /** Room for one more activation push to a bridge nobody listed; run before anything is stored. */
  const admitActivation = (endpoint: string): void => {
    const wait = isUnlisted(endpoint, config.pushOrigins)
      ? ctx.activations.open(endpoint, ctx.now())
      : 0;
    if (wait > 0) {
      ctx.logger.warn("too many activations are open", { host: endpointHost(endpoint) });
      throw new ApiError(429, "rate", "too many activations are open at this bridge", {}, wait);
    }
  };

  const { perClient, perPushOrigin } = config.createsPerHour;
  const hourly = (n: number) =>
    n > 0 ? { allow: rateLimiter(n / 60, n), wait: Math.ceil(3600 / n) } : undefined;
  const creates = { client: hourly(perClient), pushOrigin: hourly(perPushOrigin) };

  /** Room for one more subscription: keys are free, so somebody could bring any number of them. */
  const admitCreate = (client: string, endpoint: string): void => {
    for (const [limit, key, what] of [
      [creates.client, client, "from this network"],
      [creates.pushOrigin, endpointOrigin(endpoint), "for this push service"],
    ] as const) {
      if (limit && !limit.allow(key)) {
        throw new ApiError(429, "rate", `too many new subscriptions ${what}`, {}, limit.wait);
      }
    }
  };

  const checkLists = (owner: string, lists: NostrEvent[] | undefined): NostrEvent[] => {
    for (const e of lists ?? []) {
      if (!LIST_KINDS.includes(e.kind) || e.pubkey !== owner || !verifyEvent(e)) {
        throw badRequest("unverifiable list event");
      }
    }
    return lists ?? [];
  };

  const checkPrefs = (body: { preferences?: CreateBody["preferences"]; relays?: RelaysInput }) => {
    const meta = ctx.metadata();
    const problem = checkPreferences(body.preferences, body.relays, meta.preferences, meta.limits);
    if (problem) {
      throw problem.error === "relay"
        ? new ApiError(422, "relay", problem.message)
        : new ApiError(400, problem.error, problem.message);
    }
    const { words = [], hashtags = [] } = body.preferences?.mutes ?? {};
    for (const { problem } of [foldWords(words), foldWords(hashtags)]) {
      if (problem) {
        throw problem === "too_many"
          ? new ApiError(400, problem, "the muted words or hashtags are too long in all")
          : badRequest(`a muted word or hashtag has 1 to ${MAX_MUTED_WORD} characters`);
      }
    }
  };

  /**
   * The NIP-9A relays to store. While callbacks are turned off those are the stored ones that the
   * request still names: a client that changes another source must not revoke them.
   */
  const nip9aOf = (asked: Nip9aRelay[] = [], stored: Nip9aRelay[] = []): Nip9aRelay[] => {
    const relays = asked
      .filter((a) => config.acceptNip9a || stored.some((s) => sameRelay(s.url, a.url)))
      .map(({ url, d, refetch = false }) => ({ url, d, refetch }));
    if (relays.length > config.limits.max_nip9a_relays) {
      throw new ApiError(429, "limit", "max_nip9a_relays reached");
    }
    if (new Set(relays.map((a) => normalizeRelayUrl(a.url))).size < relays.length) {
      throw badRequest("relays.nip9a names a relay twice");
    }
    return relays;
  };

  const grantExpiry = (requested: number | undefined): number => {
    const now = ctx.now();
    const max = now + config.limits.max_expiry_seconds;
    if (requested !== undefined && requested <= now) {
      throw badRequest("expires_at must be in the future");
    }
    return Math.min(requested ?? max, max);
  };

  /** The sources a request names, or a registration has, that are not offered. */
  const unsupportedOf = (relays: RelaysInput | undefined): SourceName[] => {
    const out = unsupportedSources(relays, ctx.metadata());
    if (relays?.dm_relays && !config.externalDm && !out.includes("dm_relays")) {
      out.push("dm_relays");
    }
    return out;
  };

  /** What was offered when it was stored, and is not now. `attached` is on by default. */
  const noLongerOffered = (sub: SubscriptionRow): SourceName[] =>
    unsupportedOf(sub.relays).filter((s) => s !== "attached");

  /** Whether it has `post` on, here and now: only then is anybody named. */
  const hearsPosts = (sub: SubscriptionRow): boolean =>
    categoriesOf(sub.preferences, config).includes("post");

  const settingsOf = (sub: SubscriptionRow, unsupported: SourceName[] = []): Settings => ({
    id: sub.id,
    label: sub.label,
    status: sub.status,
    generation: sub.generation,
    create_id: sub.create_id,
    expires_at: sub.expires_at,
    vapid_public_key: sub.vapid_key,
    endpoint_origin: endpointOrigin(sub.endpoint),
    preferences: sub.preferences,
    relays: sub.relays,
    callbacks: callbacks.addresses(sub),
    unsupported: [...new Set([...unsupported, ...noLongerOffered(sub)])],
    has_private_mutes: sub.private_mutes !== null,
    ...(hearsPosts(sub)
      ? { author_count: Object.keys(store.getAuthors(sub.id)?.names ?? {}).length }
      : {}),
    lists: store.listRefs(sub.id),
  });

  /** A private-mutes payload where the gateway does not advertise them: `400 preference`. */
  const offerPrivateMutes = (payload: unknown): void => {
    if (typeof payload === "string" && !ctx.metadata().preferences.private_mutes) {
      throw new ApiError(400, "preference", "private_mutes not advertised");
    }
  };

  /**
   * A private-mutes payload from `pubkey`, checked by decrypting it (in memory only). The
   * messages are fixed: nothing of the payload or its plaintext is echoed or logged.
   */
  const checkPrivateMutes = (pubkey: string, payload: unknown): string | undefined => {
    if (typeof payload !== "string") {
      return undefined;
    }
    offerPrivateMutes(payload);
    const read = readPrivateMutes(
      config.secretKey,
      pubkey,
      payload,
      config.limits.max_mute_entries,
    );
    if (read === "too_many") {
      throw new ApiError(400, "too_many", "too many private mutes");
    }
    if (read === "malformed") {
      throw badRequest(
        "private_mutes must be a NIP-44 payload from the user to the gateway pubkey holding a JSON array of tags",
      );
    }
    return payload;
  };

  const ok = (body?: unknown, status = 200): Response =>
    body === undefined ? { status } : { status, body };

  // --- discovery --------------------------------------------------------------------

  r.add("GET", WELL_KNOWN_PATH, () => ok(ctx.metadata()));
  if (config.watchExternal) {
    const text = operatorPage(config);
    r.add("GET", "/", () => ({
      status: 200,
      text,
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" },
    }));
  }
  r.add("GET", "/healthz", () => {
    const h = ctx.health();
    return { status: h.ok ? 200 : 503, body: h };
  });
  /** `METRICS_TOKEN`, compared as SHA-256 digests (constant time, any length). */
  const metricsAllowed = (req: Request): boolean => {
    if (config.metricsToken === null) {
      // With one person they say when that person gets a message.
      return config.owner === undefined;
    }
    const given = createHash("sha256")
      .update(bearerToken(req) ?? "")
      .digest();
    return timingSafeEqual(given, createHash("sha256").update(config.metricsToken).digest());
  };

  r.add("GET", "/metrics", (req) => {
    if (!metricsAllowed(req)) {
      throw new ApiError(401, "invalid_token", "metrics token required");
    }
    return { status: 200, text: ctx.metricsText(), contentType: "text/plain; version=0.0.4" };
  });

  // --- subscriptions ----------------------------------------------------------------

  r.add("POST", `${api}/subscriptions`, async (req) => {
    const pubkey = await nip98(req);
    const body = parse<CreateBody>(createSchema, req.body);
    checkAccess(pubkey);
    const vapidKey = checkVapid(body.vapid_public_key);
    const keys = checkKeys(body.keys);
    // Advertised or not is checked on every create; the payload itself only when a create
    // inserts (a re-create ignores the field: stored settings stay).
    offerPrivateMutes(body.private_mutes);
    checkPrefs(body);
    const nip9a = nip9aOf(body.relays?.nip9a);
    const { activation, proven } = await checkEndpoint(
      clientKey(req.ip),
      body.endpoint,
      pubkey,
      vapidKey,
      keys.p256dh,
      body.bridge_proof,
    );
    const lists = checkLists(pubkey, body.lists);
    const now = ctx.now();
    const token = newToken();

    const existing = store.findByEndpoint(pubkey, body.endpoint);
    if (existing && existing.expires_at > now) {
      // Re-create: same id, new token, stored settings; only keys and VAPID key change.
      const keysChanged = existing.p256dh !== keys.p256dh || existing.auth !== keys.auth;
      // NIP-WP Re-create: "`gone` becomes `active`", also for a subscription that went gone
      // before its activation completed (spec-notes 13): the code is dropped.
      const revived = existing.status === "gone";
      const status = revived ? "active" : existing.status;
      store.updateSubscription(existing.id, {
        p256dh: keys.p256dh,
        auth: keys.auth,
        vapid_key: vapidKey,
        token_hash: hashToken(token),
        endpoint_rev: existing.endpoint_rev + (keysChanged || revived ? 1 : 0),
        auth_failures: 0,
        status,
        ...(revived ? { activation_code: null } : {}),
        ...(proven ? { proven: 1 } : {}),
      });
      const sub = store.getSubscription(existing.id) as SubscriptionRow;
      if (revived) {
        ctx.onChanged(sub);
      } else {
        ctx.onRefreshed(sub);
      }
      return ok({ ...settingsOf(sub), token }, 200);
    }
    const privateMutes = checkPrivateMutes(pubkey, body.private_mutes);
    if (existing) {
      // Expired but not yet collected by maintenance: the same cleanup as expiry.
      store.deleteSubscription(existing.id);
      ctx.onRemoved(existing.id);
    }
    if (store.countCounted(pubkey) >= config.limits.max_subscriptions_per_pubkey) {
      throw new ApiError(429, "limit", "max_subscriptions_per_pubkey reached");
    }
    // Gateway-wide capacity (operator caps, not advertised): only a new row counts. Not
    // `429 limit`, which tells a client to delete its own subscriptions: a full service is
    // `503` with `Retry-After`, which clients treat as try later.
    const { maxSubscriptions, maxPubkeys } = config.capacity;
    if (maxSubscriptions > 0 || maxPubkeys > 0) {
      const totals = store.totals();
      if (maxSubscriptions > 0 && totals.subscriptions >= maxSubscriptions) {
        ctx.logger.warn("subscription capacity reached", { count: totals.subscriptions });
        throw new ApiError(503, "capacity", "gateway subscription capacity reached", {}, 3600);
      }
      if (maxPubkeys > 0 && totals.pubkeys >= maxPubkeys && !store.hasPubkey(pubkey)) {
        ctx.logger.warn("pubkey capacity reached", { count: totals.pubkeys });
        throw new ApiError(503, "capacity", "gateway pubkey capacity reached", {}, 3600);
      }
    }
    admitCreate(clientKey(req.ip), body.endpoint);
    if (activation) {
      admitActivation(body.endpoint);
    }
    const meta = ctx.metadata();
    const unsupported = unsupportedOf(body.relays);
    const sub: SubscriptionRow = {
      id: randomId(128),
      pubkey,
      endpoint: body.endpoint,
      endpoint_rev: 1,
      p256dh: keys.p256dh,
      auth: keys.auth,
      vapid_key: vapidKey,
      label: body.label ?? null,
      status: activation ? "pending_activation" : "active",
      generation: 1,
      create_id: body.create_id ?? null,
      created_at: now,
      expires_at: grantExpiry(body.expires_at),
      preferences: dropLegacyOff(fillPreferences(body.preferences, meta.preferences)),
      relays: { ...offeredRelays(fillRelays(body.relays), unsupported), nip9a },
      private_mutes: privateMutes ?? null,
      token_hash: hashToken(token),
      last_delivery_at: null,
      expiring_sent: 0,
      activation_code: activation ? randomId(96) : null,
      auth_failures: 0,
      last_test_at: null,
      proven: proven ? 1 : 0,
    };
    store.tx(() => {
      store.insertSubscription(sub);
      callbacks.assign(
        sub.id,
        nip9a.map((a) => a.url),
      );
      for (const l of lists) {
        store.putList(sub.id, l);
      }
    });
    ctx.logger.info("subscription created", {
      sub: sub.id,
      user: ctx.logger.user(pubkey),
      // For `REFUSED_HOSTS`: a bridge the operator did not name.
      ...(isUnlisted(sub.endpoint, config.pushOrigins) ? { host: endpointHost(sub.endpoint) } : {}),
    });
    if (activation && sub.activation_code) {
      ctx.enqueueControl(sub, activationPayload(sub.pubkey, sub.id, sub.activation_code));
    } else {
      ctx.onChanged(sub);
    }
    return ok({ ...settingsOf(sub, unsupported), token }, 201);
  });

  r.add("GET", `${api}/subscriptions`, async (req) => {
    const pubkey = await nip98(req);
    checkAccess(pubkey);
    const now = ctx.now();
    const subscriptions: Entry[] = store
      .listByPubkey(pubkey)
      .filter((s) => s.expires_at > now)
      .map((s) => ({
        id: s.id,
        label: s.label,
        endpoint_origin: endpointOrigin(s.endpoint),
        status: s.status,
        generation: s.generation,
        expires_at: s.expires_at,
        created_at: s.created_at,
        last_delivery_at: s.last_delivery_at,
      }));
    return ok({ subscriptions });
  });

  r.add("GET", `${api}/subscriptions/:id`, async (req) => ok(settingsOf(await owned(req))));

  r.add("PATCH", `${api}/subscriptions/:id`, async (req) => {
    const sub = await owned(req);
    const body = parse<ChangeBody>(changeSchema, req.body);
    if (body.generation !== sub.generation + 1) {
      throw new ApiError(409, "generation", "stale generation", { generation: sub.generation });
    }
    const privateMutes = checkPrivateMutes(sub.pubkey, body.private_mutes);
    checkPrefs(body);
    const lists = checkLists(sub.pubkey, body.lists);
    const meta = ctx.metadata();
    const unsupported = unsupportedOf(body.relays);
    const fields: Partial<SubscriptionRow> = { generation: sub.generation + 1 };
    if (body.preferences) {
      fields.preferences = dropLegacyOff(fillPreferences(body.preferences, meta.preferences));
    }
    if (body.relays) {
      fields.relays = {
        ...offeredRelays(fillRelays(body.relays), unsupported),
        nip9a: nip9aOf(body.relays.nip9a, sub.relays.nip9a),
      };
    }
    if (body.label !== undefined) {
      fields.label = body.label;
    }
    if (body.private_mutes === null || privateMutes !== undefined) {
      fields.private_mutes = privateMutes ?? null;
    }
    // Nobody keeps whom somebody wanted to hear of.
    const forget =
      fields.preferences?.categories.includes("post") === false &&
      store.getAuthors(sub.id) !== undefined;
    store.tx(() => {
      store.updateSubscription(sub.id, fields);
      if (forget) {
        store.deleteAuthors(sub.id);
      }
      if (fields.relays) {
        callbacks.assign(
          sub.id,
          fields.relays.nip9a.map((a) => a.url),
        );
      }
      for (const l of lists) {
        store.putList(sub.id, l);
      }
    });
    if (forget) {
      store.emptyLog();
    }
    const updated = store.getSubscription(sub.id) as SubscriptionRow;
    if (body.private_mutes === null) {
      ctx.privateMutes?.forget(sub.id);
    }
    if (body.preferences || body.relays) {
      ctx.onChanged(updated);
    } else if (lists.length > 0) {
      ctx.onLists(sub.id);
    }
    return ok(settingsOf(updated, unsupported));
  });

  r.add("POST", `${api}/subscriptions/:id/lists`, (req) => {
    const sub = bearer(req);
    const body = parse<ListsBody>(listsSchema, req.body);
    const lists = checkLists(sub.pubkey, body.lists);
    store.tx(() => {
      for (const l of lists) {
        store.putList(sub.id, l);
      }
    });
    ctx.onLists(sub.id);
    return ok(undefined, 204);
  });

  r.add("POST", `${api}/subscriptions/:id/renew`, (req) => {
    const sub = bearer(req);
    const body = parse<RenewBody>(renewSchema, req.body);
    if (sub.status === "gone") {
      throw new ApiError(409, "gone", "subscription is gone");
    }
    const expiresAt = grantExpiry(body.expires_at);
    store.updateSubscription(sub.id, {
      expires_at: expiresAt,
      ...(expiresAt - ctx.now() > config.timing.expiringLeadSeconds ? { expiring_sent: 0 } : {}),
    });
    ctx.onRefreshed(store.getSubscription(sub.id) as SubscriptionRow);
    return ok({ expires_at: expiresAt });
  });

  r.add("PUT", `${api}/subscriptions/:id/endpoint`, async (req) => {
    const token = bearerToken(req);
    const snapshot = token !== undefined ? bearer(req) : await owned(req);
    const body = parse<ReplaceEndpointBody>(replaceEndpointSchema, req.body);
    try {
      checkUrl(body.endpoint, { allowInsecure: config.allowInsecureEndpoints });
    } catch (e) {
      throw new ApiError(422, "endpoint", e instanceof EndpointRefused ? e.message : "refused");
    }
    const sameOrigin = (current: SubscriptionRow) =>
      sameEndpointOrigin(current.endpoint, body.endpoint, config.pushOrigins ?? []);
    if (token !== undefined && !sameOrigin(snapshot)) {
      throw new ApiError(401, "origin_change_requires_nip98", "origin change requires NIP-98");
    }
    const vapidKey = checkVapid(body.vapid_public_key);
    const keys = checkKeys(body.keys);
    // May wait on a bridge key document fetch.
    const { activation, proven } = await checkEndpoint(
      clientKey(req.ip),
      body.endpoint,
      snapshot.pubkey,
      vapidKey,
      keys.p256dh,
      body.bridge_proof,
    );
    // Commit against the live row, re-checking the authorisation as of now: the token may
    // have been rotated, or another replacement (possibly a signed cross-origin move) may
    // have committed while this request waited.
    const { updated, was } = store.tx(() => {
      const cur = store.getSubscription(snapshot.id);
      if (!cur || cur.expires_at <= ctx.now() || cur.pubkey !== snapshot.pubkey) {
        throw notFound();
      }
      if (token !== undefined) {
        checkBearer(cur, token);
        if (!sameOrigin(cur)) {
          throw new ApiError(401, "origin_change_requires_nip98", "origin change requires NIP-98");
        }
      }
      const other = store.findByEndpoint(cur.pubkey, body.endpoint);
      if (other && other.id !== cur.id) {
        throw new ApiError(409, "endpoint_exists", "endpoint already registered", { id: other.id });
      }
      if (activation) {
        admitActivation(body.endpoint);
      }
      store.updateSubscription(cur.id, {
        endpoint: body.endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        vapid_key: vapidKey,
        endpoint_rev: cur.endpoint_rev + 1,
        status: activation ? "pending_activation" : "active",
        auth_failures: 0,
        activation_code: activation ? randomId(96) : null,
        proven: proven ? 1 : 0,
      });
      return { updated: store.getSubscription(cur.id) as SubscriptionRow, was: cur };
    });
    if (activation && updated.activation_code) {
      ctx.onRemoved(updated.id);
      ctx.enqueueControl(
        updated,
        activationPayload(updated.pubkey, updated.id, updated.activation_code),
      );
    } else if (was.status !== "active") {
      // Reviving resumes with catch-up from the kept checkpoints.
      ctx.onChanged(updated);
    } else {
      ctx.onRefreshed(updated);
    }
    return ok({ status: updated.status, expires_at: updated.expires_at });
  });

  r.add("POST", `${api}/subscriptions/:id/activate`, (req) => {
    const sub = bearer(req);
    const body = parse<{ code: string }>(activateSchema, req.body);
    if (sub.status === "pending_activation") {
      if (body.code !== sub.activation_code) {
        throw badRequest("wrong activation code");
      }
      store.updateSubscription(sub.id, { status: "active", activation_code: null });
      ctx.activations.close(sub.endpoint);
      ctx.onChanged(store.getSubscription(sub.id) as SubscriptionRow);
    }
    return ok(undefined, 204);
  });

  r.add("POST", `${api}/subscriptions/:id/test`, (req) => {
    const sub = bearer(req);
    const now = ctx.now();
    if (sub.last_test_at !== null && now - sub.last_test_at < TEST_INTERVAL_SECONDS) {
      throw new ApiError(
        429,
        "rate",
        "test rate limited",
        {},
        TEST_INTERVAL_SECONDS - (now - sub.last_test_at),
      );
    }
    if (sub.status === "gone") {
      throw new ApiError(409, "gone", "subscription is gone");
    }
    if (sub.status === "pending_activation") {
      admitActivation(sub.endpoint);
    }
    store.updateSubscription(sub.id, { last_test_at: now });
    ctx.onTest(sub);
    ctx.enqueueControl(
      sub,
      sub.status === "pending_activation" && sub.activation_code
        ? activationPayload(sub.pubkey, sub.id, sub.activation_code)
        : testPayload(sub.pubkey, sub.id),
    );
    return ok(undefined, 202);
  });

  r.add("POST", `${api}/subscriptions/:id/suppress`, (req) => {
    const sub = bearer(req);
    const body = parse<SuppressBody>(suppressSchema, req.body);
    if (body.ids.length > config.limits.max_suppress_ids) {
      throw new ApiError(400, "too_many", "too many ids");
    }
    store.addSuppressed(sub.id, body.ids, ctx.now(), config.limits.max_suppress_ids);
    return ok(undefined, 204);
  });

  const maySetAuthors = rateLimiter(AUTHORS_PER_MINUTE);

  // Nothing of the body is logged or repeated in an answer (GUIDE §1.16).
  r.add("PUT", `${api}/subscriptions/:id/authors`, (req) => {
    const sub = bearer(req);
    const {
      authors,
      replies = false,
      reposts = false,
    } = parse<AuthorsBody>(authorsSchema, req.body);
    if (!hearsPosts(sub)) {
      throw new ApiError(400, "preference", "the category post is not on");
    }
    const named = [...new Set(authors)];
    if (named.length > config.limits.max_authors) {
      throw new ApiError(400, "too_many", "too many authors");
    }
    if (!maySetAuthors(sub.id)) {
      throw new ApiError(
        429,
        "rate",
        "too many changes of the authors",
        {},
        60 / AUTHORS_PER_MINUTE,
      );
    }
    store.tx(() => {
      const max = config.maxAuthorsTotal;
      const before = max > 0 ? store.countAuthors() : 0;
      store.setAuthors(sub.id, { authors: named, replies, reposts }, ctx.now());
      const count = max > 0 ? store.countAuthors() : 0;
      // Over a cap that was lowered a list can still get shorter.
      if (count > max && count > before) {
        ctx.logger.warn("author capacity reached", { count: before });
        throw new ApiError(503, "capacity", "gateway author capacity reached", {}, 3600);
      }
    });
    // Whom somebody took off their list is nobody's business any more.
    store.emptyLog();
    ctx.onAuthors(sub.id);
    return ok(undefined, 204);
  });

  r.add("POST", `${api}/subscriptions/:id/token`, (req) => {
    const sub = bearer(req);
    const token = newToken();
    store.updateSubscription(sub.id, { token_hash: hashToken(token) });
    return ok({ token });
  });

  r.add("DELETE", `${api}/subscriptions/:id`, async (req) => {
    const sub = await bearerOrNip98(req);
    store.deleteSubscription(sub.id);
    ctx.onRemoved(sub.id);
    ctx.logger.info("subscription deleted", { sub: sub.id });
    return ok(undefined, 204);
  });

  r.add("GET", `${api}/subscriptions/:id/relays`, async (req) =>
    ok(ctx.diagnostics(await bearerOrNip98(req))),
  );

  // --- NIP-9A callbacks (GUIDE §1.5) --------------------------------------------------

  /** `404` makes relays delete a registration for good, `503` does not. */
  const callbackOf = (secret: string | undefined, onStranger?: () => void): CallbackRow => {
    const callback = callbacks.find(secret, ctx.now());
    if (!callback) {
      onStranger?.();
      throw notFound();
    }
    if (!config.acceptNip9a) {
      throw new ApiError(503, "unavailable", "callbacks are turned off", {}, 3600);
    }
    return callback;
  };

  const mayPost = rateLimiter(CALLBACK_RATE.perMinute, CALLBACK_RATE.burst);

  /**
   * Only strangers count toward the limit per client: a relay calls for all its users from one
   * address on the network, and asks for all challenges at once after a restart. A body too large
   * uses up none of the callback's own limit.
   */
  const callbackAdmission: Admission = {
    maxBodyBytes: MAX_CALLBACK_BODY,
    admit: (head, countClient) => {
      const { hash } = callbackOf(head.params.secret, countClient);
      if (head.method !== "POST") {
        return;
      }
      if (declaredBytes(head.headers) > MAX_CALLBACK_BODY) {
        throw tooLarge();
      }
      if (!mayPost(hash)) {
        throw new ApiError(429, "rate", "rate limited", {}, 10);
      }
    },
  };

  // Without a callback a gateway that takes none has no such address, as before NIP-9A.
  if (config.acceptNip9a || store.listCallbacks().length > 0) {
    const path = `${api}/9a/:secret`;
    r.add(
      "GET",
      path,
      (req) => {
        const callback = callbackOf(req.params.secret);
        const answer = answerChallenge(req.url.slice(req.url.indexOf("?") + 1));
        if (answer.status !== 200) {
          throw badRequest("no challenge that can be answered");
        }
        if (callback.verified_at === null) {
          store.verifyCallback(callback.hash, ctx.now());
        }
        return {
          status: 200,
          text: answer.body,
          headers: { "X-Content-Type-Options": "nosniff" },
        };
      },
      callbackAdmission,
    );
    r.add("POST", path, (req) => {
      // Asked again: the callback may be gone since its body began to arrive.
      ctx.inbox.take(callbackOf(req.params.secret), req.body);
      return ok();
    });
  }

  return r;
};
