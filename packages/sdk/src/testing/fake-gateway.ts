/**
 * In-memory gateway behind a `fetch` function, verifying NIP-98 with @nostr-push/protocol.
 * Just enough of the NIP's registration API to exercise a client. Test-framework-agnostic.
 */
import {
  type AuthorsBody,
  answerChallenge,
  type CreateBody,
  checkPreferences,
  dropLegacyOff,
  fillPreferences,
  fillRelays,
  type GatewayMetadata,
  LIST_KINDS,
  type NostrEvent,
  normalizeRelayUrl,
  offeredRelays,
  randomId,
  type Settings,
  unsupportedSources,
  verifyNip98,
} from "@nostr-push/protocol";
import { sampleMetadata } from "@nostr-push/protocol/fixtures";
import { verifyEvent } from "../verify.ts";

interface Sub {
  pubkey: string;
  endpoint: string;
  token: string;
  settings: Settings;
  /** The newest list per kind, as the gateway keeps them. */
  lists?: Map<number, NostrEvent>;
  /** The stored private mutes payload (ciphertext). */
  privateMutes?: string;
  /** The secret addresses relays call (NIP-9A), by normalised relay URL. */
  callbacks?: Map<string, Callback>;
  /** Whose posts ring (`PUT /authors`), while `post` is on. */
  authors?: Required<AuthorsBody>;
}

interface Callback {
  secret: string;
  state: "callback-pending" | "callback-verified" | "callback-degraded";
  message: string | null;
}

/**
 * Decrypts a NIP-44 payload from `sender` to the fake's `pubkey` (throws when it cannot), e.g.
 * `(p, s) => nip44.decrypt(p, nip44.getConversationKey(secretKey, s))` with nostr-tools and a
 * key generated in the test. The fake has no NIP-44 code of its own.
 */
export type PrivateMuteDecrypt = (payload: string, sender: string) => string;

export interface Seen {
  method: string;
  path: string;
  auth: "nip98" | "bearer" | "none";
  pubkey?: string;
  body?: unknown;
}

/**
 * A failure for `failNext`: an HTTP answer, a network error, or a response lost after the
 * gateway handled the request. An answer may say which requests it is for (`method`, `path`).
 */
export type GatewayFailure =
  | (RequestMatch & {
      status: number;
      code?: string;
      body?: Record<string, unknown>;
      retryAfter?: number;
    })
  | "network"
  | "loseResponse";

/** Which requests a `failNext` or `hold` applies to (default: any). */
export interface RequestMatch {
  method?: string;
  /** The path below the origin, e.g. `/v1/subscriptions` (a string matches exactly). */
  path?: RegExp | string;
}

const pathMatches = (want: RegExp | string, path: string): boolean =>
  typeof want === "string" ? want === path : want.test(path);

/** Where requests to other origins go unless replaced: a 404. */
export const nowhere: typeof fetch = async () => new Response(null, { status: 404 });

export class FakeGateway {
  readonly origin: string;
  readonly meta: GatewayMetadata;
  readonly subs = new Map<string, Sub>();
  readonly seen: Seen[] = [];
  readonly usedIds = new Set<string>();
  now = Math.floor(Date.now() / 1000);
  /** Return this response once for the next matching request (by method and path). */
  overrides: {
    method: string;
    path: RegExp | string;
    respond: () => Response;
    process?: boolean;
  }[] = [];
  maxBodyBytes = 524288;
  denied = new Set<string>();
  /** Requests to other origins (e.g. a relay's NIP-11 document); default 404, never recorded. */
  elsewhere: typeof fetch = nowhere;
  /**
   * While `true` every request to this origin fails as a network error (a `TypeError`, as
   * `fetch` throws) and is not recorded: the gateway is down until set back to `false`.
   */
  down = false;
  /** What relays posted to their secret addresses (NIP-9A), and how each was answered. */
  readonly called: { relay: string | null; status: number; body: unknown }[] = [];
  /** Set (with `meta.pubkey` and `preferences.private_mutes: true`) by `privateMutes`. */
  decryptPrivateMutes: PrivateMuteDecrypt | undefined;

  constructor(origin = "https://push.example.com", meta: Partial<GatewayMetadata> = {}) {
    this.origin = origin;
    this.meta = { ...sampleMetadata, api: `${origin}/v1`, ...meta };
  }

  readonly #holds: { match: RequestMatch; arrived: () => void; gate: Promise<void> }[] = [];

  /**
   * Answers the next matching request with `failure` (once). The request is given by `match`,
   * or by the failure's own `method` and `path`.
   */
  failNext(failure: GatewayFailure, match: RequestMatch = {}): void {
    const on = typeof failure === "string" ? match : { ...match, ...failure };
    const networkError = () => {
      throw new TypeError("network error");
    };
    this.overrides.push({
      method: on.method ?? "*",
      path: on.path ?? /.*/,
      ...(failure === "network"
        ? { respond: networkError }
        : failure === "loseResponse"
          ? { respond: networkError, process: true }
          : {
              respond: () =>
                new Response(
                  JSON.stringify({
                    ...(failure.code ? { error: failure.code } : {}),
                    ...failure.body,
                  }),
                  {
                    status: failure.status,
                    headers: {
                      "Content-Type": "application/json",
                      ...(failure.retryAfter !== undefined
                        ? { "Retry-After": String(failure.retryAfter) }
                        : {}),
                    },
                  },
                ),
            }),
    });
  }

  /**
   * Holds the next request matching `match` until `release()`; `reached` resolves once it
   * arrived. The request is then handled as usual.
   */
  hold(match: RequestMatch = {}): { reached: Promise<void>; release: () => void } {
    let release = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reached = new Promise<void>((r) => {
      arrived = r;
    });
    this.#holds.push({ match, arrived, gate });
    return { reached, release };
  }

  /** Adds a subscription as if created elsewhere (another tab, device or app version). */
  seed(
    pubkey: string,
    endpoint: string,
    settings: Partial<Settings> = {},
  ): { id: string; token: string } {
    const id = randomId(128);
    const token = randomId(256);
    this.subs.set(id, {
      pubkey,
      endpoint,
      token,
      settings: {
        id,
        label: null,
        status: "active",
        generation: 1,
        create_id: null,
        expires_at: this.now + 2592000,
        vapid_public_key: this.meta.vapid_public_key,
        endpoint_origin: new URL(endpoint).origin,
        preferences: fillPreferences(undefined, this.meta.preferences),
        relays: offeredRelays(fillRelays(undefined), []),
        callbacks: {},
        unsupported: [],
        has_private_mutes: false,
        lists: [],
        ...settings,
      },
    });
    return { id, token };
  }

  /**
   * The `p` pubkeys of a subscription's private mutes (decrypted), `null` if none. Without a
   * decrypt function: the stored payload as one entry.
   */
  privateMutes(id: string): string[] | null {
    const sub = this.subs.get(id);
    const payload = sub?.privateMutes;
    if (!sub || payload === undefined) {
      return null;
    }
    const tags = this.decryptPrivateMutes ? this.#readPrivateMutes(sub.pubkey, payload) : "";
    return Array.isArray(tags) ? tags : [payload];
  }

  /** The decrypted `p` pubkeys, or the gateway's error code. */
  #readPrivateMutes(sender: string, payload: unknown): string[] | string {
    // The NIP-44 v2 payload bounds, checked before decrypting (as the gateway).
    const n = String(payload).length;
    if (n < 132 || n > 87472) {
      return "bad_request";
    }
    let tags: unknown;
    try {
      tags = JSON.parse((this.decryptPrivateMutes as PrivateMuteDecrypt)(String(payload), sender));
    } catch {
      return "bad_request";
    }
    if (
      !Array.isArray(tags) ||
      !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
    ) {
      return "bad_request";
    }
    const valid = (tags as string[][])
      .filter((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1] ?? ""))
      .map((t) => t[1] as string);
    // Repeats count toward the limit (as the gateway).
    const max = this.meta.limits?.max_mute_entries;
    return max !== undefined && valid.length > max ? "too_many" : [...new Set(valid)];
  }

  /**
   * The gateway's check of `private_mutes` (as the reference gateway); a 400 or nothing.
   * `offered`: only whether they are advertised (a re-create, which ignores the payload).
   */
  #privateMutesProblem(sender: string, payload: unknown, offered = false): Response | undefined {
    if (payload === undefined || payload === null) {
      return undefined;
    }
    if (typeof payload !== "string") {
      return this.#json(400, { error: "bad_request" });
    }
    if (!this.meta.preferences.private_mutes || !this.decryptPrivateMutes) {
      return this.#json(400, { error: "preference" });
    }
    if (offered) {
      return undefined;
    }
    const read = this.#readPrivateMutes(sender, payload);
    return typeof read === "string" ? this.#json(400, { error: read }) : undefined;
  }

  /** The lists the gateway keeps for a subscription (newest per kind), by kind. */
  lists(id: string): NostrEvent[] {
    return [...(this.subs.get(id)?.lists?.values() ?? [])].sort((a, b) => a.kind - b.kind);
  }

  /**
   * Keeps `lists` as the gateway does (newest per kind: `created_at`, then the lower id), after
   * the same checks (list kind, the subscriber's own, valid signature). `false`: refused.
   */
  #putLists(sub: Sub, lists: unknown): boolean {
    if (lists === undefined) {
      return true;
    }
    if (!listsOk(sub.pubkey, lists)) {
      return false;
    }
    sub.lists ??= new Map();
    for (const e of lists as NostrEvent[]) {
      const cur = sub.lists.get(e.kind);
      if (
        !cur ||
        e.created_at > cur.created_at ||
        (e.created_at === cur.created_at && e.id < cur.id)
      ) {
        sub.lists.set(e.kind, e);
      }
    }
    sub.settings.lists = [...sub.lists.values()]
      .sort((a, b) => a.kind - b.kind)
      .map((l) => ({ kind: l.kind, id: l.id, created_at: l.created_at }));
    return true;
  }

  /** Whose posts ring for a subscription (`PUT /authors`); `undefined` until a list came. */
  authors(id: string): Required<AuthorsBody> | undefined {
    return this.subs.get(id)?.authors;
  }

  /** The list and its count are there only while `post` is on. */
  #countAuthors(sub: Sub): void {
    if (sub.settings.preferences.categories.includes("post")) {
      sub.settings.author_count = sub.authors?.authors.length ?? 0;
    } else {
      delete sub.authors;
      delete sub.settings.author_count;
    }
  }

  #setAuthors(sub: Sub, body: Partial<AuthorsBody> | undefined): Response {
    const { authors, replies = false, reposts = false } = body ?? {};
    if (
      !Array.isArray(authors) ||
      !authors.every((a) => /^[0-9a-f]{64}$/.test(a)) ||
      typeof replies !== "boolean" ||
      typeof reposts !== "boolean"
    ) {
      return this.#json(400, { error: "bad_request" });
    }
    if (sub.settings.author_count === undefined) {
      return this.#json(400, { error: "preference" });
    }
    const named = [...new Set(authors)];
    if (named.length > (this.meta.limits?.max_authors ?? 50)) {
      return this.#json(400, { error: "too_many" });
    }
    sub.authors = { authors: named, replies, reposts };
    this.#countAuthors(sub);
    return new Response(null, { status: 204 });
  }

  /** The push service reported the endpoint gone (of one subscription, or of all). */
  setGone(id?: string): void {
    for (const sub of this.#some(id)) {
      sub.settings.status = "gone";
    }
  }

  /** The lease ran out: the next request finds the subscription deleted (`404`). */
  expire(id?: string): void {
    for (const sub of this.#some(id)) {
      sub.settings.expires_at = this.now;
    }
  }

  /**
   * The gateway's key changed: every relay has a new secret address and has to be told, the old
   * ones answer `404`.
   */
  renewCallbacks(): void {
    for (const sub of this.subs.values()) {
      sub.callbacks?.clear();
      this.#assignCallbacks(sub);
    }
  }

  /** The last call of `relay` was wrong (`callback-degraded` in the diagnostics). */
  degradeCallback(relay: string, message: string | null = null): void {
    for (const sub of this.subs.values()) {
      const callback = sub.callbacks?.get(normalizeRelayUrl(relay));
      if (callback) {
        callback.state = "callback-degraded";
        callback.message = message;
      }
    }
  }

  /** One address for each relay in `relays.nip9a`; a relay that stays keeps its own. */
  #assignCallbacks(sub: Sub): void {
    const old = sub.callbacks ?? new Map<string, Callback>();
    sub.callbacks = new Map();
    sub.settings.callbacks = {};
    for (const { url } of sub.settings.relays.nip9a) {
      const relay = normalizeRelayUrl(url);
      const callback = old.get(relay) ?? {
        secret: randomId(256),
        state: "callback-pending" as const,
        message: null,
      };
      sub.callbacks.set(relay, callback);
      sub.settings.callbacks[url] = `${this.origin}/v1/9a/${callback.secret}`;
    }
  }

  /** The gateway's checks of `relays.nip9a`: a relay named twice, or too many of them. */
  #nip9aProblem(relays: CreateBody["relays"]): Response | undefined {
    const asked = this.meta.accepts_nip9a ? (relays?.nip9a ?? []) : [];
    if (new Set(asked.map((r) => normalizeRelayUrl(r.url))).size < asked.length) {
      return this.#json(400, { error: "bad_request" });
    }
    const max = this.meta.limits?.max_nip9a_relays;
    return max !== undefined && asked.length > max
      ? this.#json(429, { error: "limit" })
      : undefined;
  }

  /** A relay calls: `GET` with a challenge, `POST` with an event. */
  #callback(secret: string, method: string, query: string, body: string | undefined): Response {
    for (const sub of this.subs.values()) {
      for (const [relay, callback] of sub.callbacks ?? []) {
        if (callback.secret !== secret || sub.settings.expires_at <= this.now) {
          continue;
        }
        if (!this.meta.accepts_nip9a) {
          return new Response(null, { status: 503 });
        }
        if (method === "POST") {
          this.called.push({ relay, status: 200, body: JSON.parse(body ?? "null") });
          return new Response(null, { status: 200 });
        }
        const answer = answerChallenge(query);
        if (answer.status !== 200) {
          return new Response(null, { status: answer.status });
        }
        callback.state = "callback-verified";
        return new Response(answer.body, { headers: { "Content-Type": "text/plain" } });
      }
    }
    if (method === "POST") {
      this.called.push({ relay: null, status: 404, body: JSON.parse(body ?? "null") });
    }
    return new Response(null, { status: 404 });
  }

  #some(id: string | undefined): Sub[] {
    if (id === undefined) {
      return [...this.subs.values()];
    }
    const sub = this.subs.get(id);
    if (!sub) {
      throw new Error(`no subscription ${id}`);
    }
    return [sub];
  }

  /** Request bodies seen for `method` and a path matching `path`, in order. */
  bodies(method: string, path: RegExp = /.*/): unknown[] {
    return this.seen.filter((s) => s.method === method && path.test(s.path)).map((s) => s.body);
  }

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (new URL(url).origin !== this.origin) {
      return this.elsewhere(input, init);
    }
    if (this.down) {
      throw new TypeError("network error");
    }
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    const headers = new Headers(init?.headers);
    const path = url.slice(this.origin.length);
    const matches = (m: RequestMatch) =>
      (m.method === undefined || m.method === method) &&
      (m.path === undefined || pathMatches(m.path, path));
    const h = this.#holds.findIndex((x) => matches(x.match));
    if (h >= 0) {
      const [held] = this.#holds.splice(h, 1);
      held?.arrived();
      await held?.gate;
    }
    const o = this.overrides.findIndex(
      (x) => (x.method === "*" || x.method === method) && pathMatches(x.path, path),
    );
    if (o >= 0) {
      const ov = this.overrides[o];
      this.overrides.splice(o, 1);
      if (ov?.process) {
        await this.#handle(url, method, path, headers, body);
      }
      return ov?.respond() ?? new Response(null, { status: 500 });
    }
    return this.#handle(url, method, path, headers, body);
  };

  #json(status: number, body?: unknown): Response {
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  async #handle(
    url: string,
    method: string,
    path: string,
    headers: Headers,
    body: string | undefined,
  ): Promise<Response> {
    if (path === "/.well-known/nostr-push.json") {
      this.seen.push({ method, path, auth: "none" });
      return this.#json(200, this.meta);
    }
    // Not in `seen`: these are a relay's requests, not the client's.
    const callback = /^\/v1\/9a\/([^/?]+)(?:\?(.*))?$/.exec(path);
    if (callback) {
      return this.#callback(callback[1] as string, method, callback[2] ?? "", body);
    }
    if (body && body.length > this.maxBodyBytes) {
      return this.#json(413, { error: "too_large" });
    }
    const authz = headers.get("Authorization") ?? "";
    let pubkey: string | undefined;
    let auth: Seen["auth"] = "none";
    if (authz.startsWith("Nostr ")) {
      const r = await verifyNip98(authz, {
        url,
        method,
        body,
        now: this.now,
        checkAndRemember: (id) => {
          if (this.usedIds.has(id)) {
            return true;
          }
          this.usedIds.add(id);
          return false;
        },
      });
      if (!r.ok) {
        return this.#json(401, { error: "auth", message: r.reason });
      }
      pubkey = r.pubkey;
      auth = "nip98";
    } else if (authz.startsWith("Bearer ")) {
      auth = "bearer";
    }
    for (const [key, s] of this.subs) {
      if (s.settings.expires_at <= this.now) {
        this.subs.delete(key);
      }
    }
    const parsed = body ? JSON.parse(body) : undefined;
    this.seen.push({ method, path, auth, ...(pubkey ? { pubkey } : {}), body: parsed });
    if (pubkey && this.denied.has(pubkey)) {
      return this.#json(403, { error: "closed" });
    }

    const m = /^\/v1\/subscriptions(?:\/([^/]+))?(?:\/([a-z]+))?$/.exec(path);
    if (!m) {
      return this.#json(404, { error: "not_found" });
    }
    const [, id, action] = m;
    if (!id) {
      if (!pubkey) {
        return this.#json(401, { error: "auth" });
      }
      if (method === "GET") {
        return this.#json(200, {
          subscriptions: [...this.subs.values()]
            .filter((s) => s.pubkey === pubkey)
            .map((s) => ({
              id: s.settings.id,
              label: s.settings.label,
              endpoint_origin: s.settings.endpoint_origin,
              status: s.settings.status,
              generation: s.settings.generation,
              expires_at: s.settings.expires_at,
              created_at: this.now,
              last_delivery_at: null,
            })),
        });
      }
      return this.#create(pubkey, parsed as CreateBody);
    }
    const sub = this.subs.get(id);
    const bearerOk = sub && authz === `Bearer ${sub.token}`;
    const nip98Ok = sub && pubkey === sub.pubkey;
    if (!sub || (!bearerOk && !nip98Ok)) {
      return auth === "bearer" && sub
        ? this.#json(401, { error: "invalid_token" })
        : this.#json(404, { error: "not_found" });
    }
    switch (`${method} ${action ?? ""}`) {
      case "GET ":
        return nip98Ok ? this.#json(200, sub.settings) : this.#json(401, { error: "auth" });
      case "PATCH ": {
        if (!nip98Ok) {
          return this.#json(401, { error: "auth" });
        }
        if (parsed.generation !== sub.settings.generation + 1) {
          return this.#json(409, { error: "generation", generation: sub.settings.generation });
        }
        const refused =
          this.#prefsProblem(parsed) ??
          this.#nip9aProblem(parsed.relays) ??
          this.#privateMutesProblem(sub.pubkey, parsed.private_mutes);
        if (refused) {
          return refused;
        }
        if (!this.#putLists(sub, parsed.lists)) {
          return this.#json(400, { error: "bad_request" });
        }
        if (parsed.private_mutes !== undefined) {
          if (parsed.private_mutes === null) {
            delete sub.privateMutes;
          } else {
            sub.privateMutes = parsed.private_mutes;
          }
          sub.settings.has_private_mutes = sub.privateMutes !== undefined;
        }
        if (parsed.preferences) {
          sub.settings.preferences = dropLegacyOff(
            fillPreferences(parsed.preferences, this.meta.preferences),
          );
          this.#countAuthors(sub);
        }
        if (parsed.label !== undefined) {
          sub.settings.label = parsed.label;
        }
        if (parsed.relays) {
          sub.settings.relays = this.#relays(
            parsed.relays,
            unsupportedSources(parsed.relays, this.meta),
          );
          this.#assignCallbacks(sub);
        }
        sub.settings.generation++;
        return this.#json(200, sub.settings);
      }
      case "DELETE ":
        this.subs.delete(id);
        return new Response(null, { status: 204 });
      case "POST lists":
        return this.#putLists(sub, parsed?.lists ?? null)
          ? new Response(null, { status: 204 })
          : this.#json(400, { error: "bad_request" });
      case "POST activate":
      case "POST suppress":
        return new Response(null, { status: 204 });
      case "POST test":
        return new Response(null, { status: 202 });
      case "POST renew":
        if (sub.settings.status === "gone") {
          return this.#json(409, { error: "gone" });
        }
        sub.settings.expires_at = this.now + 2592000;
        return this.#json(200, { expires_at: sub.settings.expires_at });
      case "POST token":
        sub.token = randomId(256);
        return this.#json(200, { token: sub.token });
      case "PUT endpoint": {
        const holder = [...this.subs.values()].find(
          (s) => s !== sub && s.pubkey === sub.pubkey && s.endpoint === parsed.endpoint,
        );
        if (holder) {
          return this.#json(409, { error: "endpoint_exists", id: holder.settings.id });
        }
        const newOrigin = new URL(parsed.endpoint).origin;
        if (bearerOk && newOrigin !== sub.settings.endpoint_origin) {
          return this.#json(401, { error: "origin_change_requires_nip98" });
        }
        sub.endpoint = parsed.endpoint;
        sub.settings.endpoint_origin = newOrigin;
        sub.settings.status = "active";
        return this.#json(200, { status: "active", expires_at: sub.settings.expires_at });
      }
      case "PUT authors":
        // A gateway from before the category does not know the path.
        return !this.meta.preferences.opt_in_categories?.includes("post")
          ? this.#json(404, { error: "not_found" })
          : bearerOk
            ? this.#setAuthors(sub, parsed)
            : this.#json(401, { error: "auth" });
      case "GET relays":
        return this.#json(200, {
          readiness: { public: "ok", dm: "off" },
          missing_lists: [],
          gap: null,
          // While it takes no calls it says nothing of them, and keeps the addresses.
          relays: [...((this.meta.accepts_nip9a && sub.callbacks) || [])].map(
            ([url, { state, message }]) => ({
              url,
              sources: ["nip9a"],
              state: { callback: state },
              message,
            }),
          ),
        });
      default:
        return this.#json(404, { error: "not_found" });
    }
  }

  /** `relays` as the gateway stores them. */
  #relays(input: CreateBody["relays"], unsupported: Settings["unsupported"]): Settings["relays"] {
    const relays = offeredRelays(fillRelays(input), unsupported);
    return { ...relays, nip9a: relays.nip9a.map((r) => ({ ...r, refetch: r.refetch === true })) };
  }

  /** The gateway's check of advertised vocabulary and limits (`400`, or `422 relay`). */
  #prefsProblem(b: Pick<CreateBody, "preferences" | "relays">): Response | undefined {
    const p = checkPreferences(b.preferences, b.relays, this.meta.preferences, this.meta.limits);
    return p && this.#json(p.error === "relay" ? 422 : 400, { error: p.error, message: p.message });
  }

  #create(pubkey: string, b: CreateBody): Response {
    const existing = [...this.subs.values()].find(
      (s) => s.pubkey === pubkey && s.endpoint === b.endpoint,
    );
    // The subscriber is the payload's sender. A re-create ignores the payload: only whether
    // private mutes are offered is checked then.
    const refused =
      this.#prefsProblem(b) ??
      this.#nip9aProblem(b.relays) ??
      this.#privateMutesProblem(pubkey, b.private_mutes, existing !== undefined);
    if (refused) {
      return refused;
    }
    // Checked first, as the gateway does (also for a re-create, which then ignores them).
    if (b.lists !== undefined && !listsOk(pubkey, b.lists)) {
      return this.#json(400, { error: "bad_request" });
    }
    if (existing) {
      // A re-create changes only keys and VAPID key: `lists` in the body are ignored.
      existing.token = randomId(256);
      existing.settings.status = "active";
      return this.#json(200, { ...existing.settings, token: existing.token });
    }
    const live = [...this.subs.values()].filter(
      (s) => s.pubkey === pubkey && s.settings.status !== "gone",
    );
    const max = this.meta.limits?.max_subscriptions_per_pubkey;
    if (max !== undefined && live.length >= max) {
      return this.#json(429, { error: "limit" });
    }
    const unsupported = unsupportedSources(b.relays, this.meta);
    const settings: Settings = {
      id: randomId(128),
      label: b.label ?? null,
      status: "active",
      generation: 1,
      create_id: b.create_id ?? null,
      expires_at: this.now + 2592000,
      vapid_public_key: b.vapid_public_key,
      endpoint_origin: new URL(b.endpoint).origin,
      preferences: dropLegacyOff(fillPreferences(b.preferences, this.meta.preferences)),
      relays: this.#relays(b.relays, unsupported),
      callbacks: {},
      unsupported,
      has_private_mutes: typeof b.private_mutes === "string",
      lists: [],
    };
    const token = randomId(256);
    const sub: Sub = {
      pubkey,
      endpoint: b.endpoint,
      token,
      settings,
      ...(typeof b.private_mutes === "string" ? { privateMutes: b.private_mutes } : {}),
    };
    if (!this.#putLists(sub, b.lists)) {
      return this.#json(400, { error: "bad_request" });
    }
    this.#assignCallbacks(sub);
    this.#countAuthors(sub);
    this.subs.set(settings.id, sub);
    return this.#json(201, { ...settings, token });
  }
}

/** The gateway's check of `lists`: list kinds, by the subscriber, validly signed. */
const listsOk = (pubkey: string, lists: unknown): boolean =>
  Array.isArray(lists) &&
  lists.every(
    (e: NostrEvent) => LIST_KINDS.includes(e?.kind) && e.pubkey === pubkey && verifyEvent(e),
  );

export interface FakeGatewayOptions {
  /** Default `https://push.example.com`. */
  origin?: string;
  /** Replaces members of the sample metadata. */
  metadata?: Partial<GatewayMetadata>;
  /** Subscriptions an account may have before a create answers `429 limit`. */
  maxSubscriptions?: number;
  /**
   * Private mutes: advertised with this gateway `pubkey` and checked with `decrypt` (from the
   * test's own NIP-44 code and a key generated in the test; see `PrivateMuteDecrypt`).
   */
  privateMutes?: { pubkey: string; decrypt: PrivateMuteDecrypt };
}

/** A `FakeGateway`; pass its `fetch` to the client under test. */
export const createFakeGateway = (opts: FakeGatewayOptions = {}): FakeGateway => {
  const gateway = new FakeGateway(opts.origin, opts.metadata);
  if (opts.privateMutes) {
    gateway.meta.pubkey = opts.privateMutes.pubkey;
    gateway.meta.preferences = { ...gateway.meta.preferences, private_mutes: true };
    gateway.decryptPrivateMutes = opts.privateMutes.decrypt;
  }
  if (opts.maxSubscriptions !== undefined) {
    gateway.meta.limits = {
      ...gateway.meta.limits,
      max_subscriptions_per_pubkey: opts.maxSubscriptions,
    };
  }
  return gateway;
};
