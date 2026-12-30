/**
 * Bridge core, independent of the HTTP server: handle issuance bound to one gateway VAPID key,
 * `bridge_proof` issuance, and blind Web Push → APNs forwarding with the GUIDE §3 response
 * mapping. The bridge never sees plaintext: it forwards the `aes128gcm` body as base64.
 */
import { timingSafeEqual } from "node:crypto";
import {
  type BridgeProof,
  base64Encode,
  base64urlDecode,
  canonicalBase64url,
  getPublicKey,
  isLowerHex,
  randomId,
  signBridgeProof,
  unixNow,
} from "@nostr-push/protocol";
import { verifyVapidAuthorization } from "@nostr-push/protocol/webpush";
import type { ApnsResponse, ApnsSender } from "./apns.ts";
import type { BridgeConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { type ApnsEnvironment, type HandleRow, type HandleStore, hashSecret } from "./store.ts";

export interface BridgeResult {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

const error = (
  status: number,
  code: string,
  headers?: Record<string, string>,
  message?: string,
): BridgeResult => ({
  status,
  body: { error: code, ...(message ? { message } : {}) },
  ...(headers ? { headers } : {}),
});

/** Possession check: lifetime of a challenge code and wrong answers before it is dropped. */
export const CHALLENGE_TTL_SECONDS = 600;
export const CHALLENGE_MAX_ATTEMPTS = 5;

/** The generic alert shown when the Notification Service Extension cannot rewrite it. */
export const FALLBACK_ALERT = { title: "Nostr", body: "New notification" };

const ENVIRONMENTS: readonly ApnsEnvironment[] = ["production", "sandbox"];
const URGENCIES = ["very-low", "low", "normal", "high"];
const DEVICE_TOKEN = /^[0-9a-fA-F]{32,256}$/;

const isP256Point = (s: unknown): s is string => {
  if (typeof s !== "string") {
    return false;
  }
  try {
    const b = base64urlDecode(s);
    return b.length === 65 && b[0] === 4;
  } catch {
    return false;
  }
};

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

export interface BridgeDeps {
  config: BridgeConfig;
  store: HandleStore;
  apns: ApnsSender;
  log: Logger;
  now?: () => number;
}

export class Bridge {
  readonly #c: BridgeConfig;
  readonly #store: HandleStore;
  readonly #apns: ApnsSender;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly pubkey: string;
  /** Per-handle backoff after APNs throttles one device token (unix seconds). */
  readonly #backoff = new Map<string, number>();

  constructor(d: BridgeDeps) {
    this.#c = d.config;
    this.#store = d.store;
    this.#apns = d.apns;
    this.#log = d.log;
    this.#now = d.now ?? unixNow;
    this.pubkey = getPublicKey(d.config.secretKey);
  }

  /** `/.well-known/nostr-push-bridge.json`: current and previous signing keys. */
  keyDocument(): { pubkeys: string[] } {
    return { pubkeys: [this.pubkey, ...this.#c.previousPubkeys.filter((p) => p !== this.pubkey)] };
  }

  endpointOf(row: Pick<HandleRow, "environment" | "handle">): string {
    return `${this.#c.origin}/v1/apns/${row.environment}/${row.handle}`;
  }

  #proof(row: HandleRow, recipient: string, p256dh: string): BridgeProof {
    return signBridgeProof(
      {
        endpoint: this.endpointOf(row),
        vapidPublicKey: row.vapid_key,
        recipient,
        p256dh,
        expiresAt: this.#now() + this.#c.proofTtlSeconds,
      },
      this.#c.secretKey,
    );
  }

  #appAuthorized(authorization: string | undefined): boolean {
    const expected = this.#c.appAuthToken;
    return (
      expected !== "" &&
      authorization?.startsWith("Bearer ") === true &&
      safeEqual(authorization.slice(7), expected)
    );
  }

  #owned(handle: string, authorization: string | undefined): HandleRow | BridgeResult {
    const row = this.#store.get(handle);
    const secret = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!row || secret === undefined || !safeEqual(hashSecret(secret), row.secret_hash)) {
      return error(401, "auth");
    }
    if (row.revoked) {
      return error(410, "revoked");
    }
    this.#store.used(handle, this.#now());
    return row;
  }

  /**
   * Device-possession check: a background (silent) push carrying a one-time code goes to
   * `deviceToken`; only an app instance that receives it can complete `verify`. A background
   * push shows nothing, so an unverified token never sees an alert from this bridge.
   */
  async #challenge(
    row: Pick<HandleRow, "handle" | "environment">,
    deviceToken: string,
  ): Promise<BridgeResult | undefined> {
    const code = randomId(128);
    this.#store.setChallenge(
      row.handle,
      deviceToken,
      hashSecret(code),
      this.#now() + CHALLENGE_TTL_SECONDS,
    );
    let res: ApnsResponse;
    try {
      res = await this.#apns.send({
        environment: row.environment,
        deviceToken,
        headers: {
          "apns-push-type": "background",
          "apns-topic": this.#c.apns?.topic ?? "",
          "apns-expiration": String(this.#now() + CHALLENGE_TTL_SECONDS),
          "apns-priority": "5",
        },
        payload: JSON.stringify({ aps: { "content-available": 1 }, np_challenge: code }),
      });
    } catch {
      return error(503, "vendor_unavailable", { "retry-after": "30" });
    }
    if (res.status === 200) {
      return undefined;
    }
    if (res.status === 410 || (res.status === 400 && res.reason === "BadDeviceToken")) {
      return error(400, "device_token");
    }
    return res.status >= 500 || res.status === 429
      ? error(503, "vendor_unavailable", { "retry-after": String(res.retryAfter ?? 30) })
      : error(502, "vendor_rejected");
  }

  /**
   * App → bridge: issue a handle bound to one gateway VAPID key. The app authenticates by the
   * bridge's own means (here a shared token; production bridges use App Attest or accounts),
   * then proves it receives pushes on the device token (`verify`) before the handle forwards
   * anything or a `bridge_proof` is issued.
   */
  async issueHandle(authorization: string | undefined, body: unknown): Promise<BridgeResult> {
    if (!this.#appAuthorized(authorization)) {
      return error(401, "auth");
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const environment = b.environment ?? "production";
    if (!ENVIRONMENTS.includes(environment as ApnsEnvironment)) {
      return error(400, "environment");
    }
    if (typeof b.device_token !== "string" || !DEVICE_TOKEN.test(b.device_token)) {
      return error(400, "device_token");
    }
    if (!isP256Point(b.vapid_public_key)) {
      return error(400, "vapid_public_key");
    }
    if (!this.#c.apns?.keys[environment as ApnsEnvironment]) {
      const message = `this bridge has no APNs key for the ${environment} environment`;
      return error(400, "environment_unavailable", undefined, message);
    }
    const secret = randomId(256);
    const row = {
      handle: randomId(128),
      environment: environment as ApnsEnvironment,
      vapidKey: canonicalBase64url(b.vapid_public_key),
      secretHash: hashSecret(secret),
      now: this.#now(),
    };
    this.#store.insert(row);
    const failed = await this.#challenge(row, b.device_token.toLowerCase());
    if (failed) {
      this.#store.delete(row.handle);
      return failed;
    }
    this.#log.info("handle issued", { handle: this.#log.handle(row.handle), env: environment });
    return {
      status: 201,
      body: {
        handle: row.handle,
        handle_secret: secret,
        endpoint: this.endpointOf(row),
        vapid_public_key: row.vapidKey,
        verification: "pending",
      },
    };
  }

  /**
   * App → bridge: the code from the challenge push. Verifies a new handle, or switches a
   * handle to its pending device token. With `recipient` and `p256dh` the answer carries a
   * `bridge_proof` (the app uses it for a create, or a re-create after a gateway saw `410`).
   */
  verify(handle: string, authorization: string | undefined, body: unknown): BridgeResult {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row;
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const wantsProof = b.recipient !== undefined || b.p256dh !== undefined;
    if (wantsProof && (!isLowerHex(b.recipient, 32) || !isP256Point(b.p256dh))) {
      return error(400, "proof_input");
    }
    if (
      typeof b.code !== "string" ||
      row.challenge_hash === null ||
      row.challenge_expires <= this.#now()
    ) {
      return error(403, "challenge");
    }
    if (!safeEqual(hashSecret(b.code), row.challenge_hash)) {
      this.#store.failChallenge(handle, CHALLENGE_MAX_ATTEMPTS);
      return error(403, "challenge");
    }
    this.#store.completeChallenge(handle, this.#now());
    this.#backoff.delete(handle);
    const fresh = this.#store.get(handle) as HandleRow;
    this.#log.info("handle verified", { handle: this.#log.handle(handle) });
    return {
      status: 200,
      body: {
        endpoint: this.endpointOf(fresh),
        ...(wantsProof
          ? { bridge_proof: this.#proof(fresh, b.recipient as string, b.p256dh as string) }
          : {}),
      },
    };
  }

  /** App → bridge: a fresh proof for one recipient account (the VAPID key stays bound). */
  issueProof(handle: string, authorization: string | undefined, body: unknown): BridgeResult {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row;
    }
    if (!row.verified || row.over_at !== null) {
      return error(409, "unverified");
    }
    const b = (body ?? {}) as Record<string, unknown>;
    if (!isLowerHex(b.recipient, 32) || !isP256Point(b.p256dh)) {
      return error(400, "proof_input");
    }
    return {
      status: 200,
      body: {
        endpoint: this.endpointOf(row),
        bridge_proof: this.#proof(row, b.recipient, b.p256dh),
      },
    };
  }

  /**
   * App → bridge, at each start: the device token it has now. If it is the one the handle has,
   * that is all. Otherwise the handle (and so the endpoint) stays, the new token is held pending
   * and a challenge push goes to it; the mapping changes only when `verify` gets the code, so a
   * handle secret alone cannot point the handle at another device.
   */
  async updateToken(
    handle: string,
    authorization: string | undefined,
    body: unknown,
  ): Promise<BridgeResult> {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row;
    }
    const given = (body as { device_token?: unknown } | null)?.device_token;
    if (typeof given !== "string" || !DEVICE_TOKEN.test(given)) {
      return error(400, "device_token");
    }
    const token = given.toLowerCase();
    if (token === row.device_token) {
      this.#store.confirmToken(handle, this.#now());
      return { status: 200, body: { verification: "verified" } };
    }
    const failed = await this.#challenge(row, token);
    return failed ?? { status: 202, body: { verification: "pending" } };
  }

  /** App → bridge: revoke the handle; authenticated deliveries then get `410`. */
  revoke(handle: string, authorization: string | undefined): BridgeResult {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row.status === 410 ? { status: 204 } : row;
    }
    this.#store.revoke(handle, this.#now());
    this.#log.info("handle revoked", { handle: this.#log.handle(handle) });
    return { status: 204 };
  }

  /**
   * Gateway → bridge: an RFC 8030 push. Authentication comes first: nothing about the handle
   * is disclosed, and nothing is forwarded, to a request without a valid VAPID JWT for the
   * key the handle is bound to.
   */
  async deliver(
    environment: string,
    handle: string,
    headers: Record<string, string | string[] | undefined>,
    body: Uint8Array,
  ): Promise<BridgeResult> {
    const row = await this.authorizeDelivery(environment, handle, headers);
    return "handle" in row ? this.forward(row, headers, body) : row;
  }

  /**
   * The authentication part of a delivery, run before the body is read: VAPID JWT, known
   * and verified handle, bound key. Returns the handle row, or the answer to send.
   */
  async authorizeDelivery(
    environment: string,
    handle: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<HandleRow | BridgeResult> {
    const auth = await verifyVapidAuthorization(header(headers, "authorization"), {
      audience: this.#c.origin,
      now: this.#now(),
    });
    if (!auth.ok) {
      return error(401, "vapid", { "www-authenticate": "vapid" });
    }
    const row = this.#store.get(handle);
    // An unverified handle was never given a proof, so no gateway can know it yet.
    if (!row || row.environment !== environment || !row.verified) {
      return error(404, "unknown_handle");
    }
    if (canonicalBase64url(auth.key) !== row.vapid_key) {
      return error(403, "vapid_key");
    }
    return row;
  }

  /**
   * The rest of a delivery, for a row `authorizeDelivery` returned. The handle is read again
   * here, after the body arrived: a revocation or a verified token change that completed
   * meanwhile is honoured (the device token used is the current one).
   */
  async forward(
    authorized: HandleRow,
    headers: Record<string, string | string[] | undefined>,
    body: Uint8Array,
  ): Promise<BridgeResult> {
    const handle = authorized.handle;
    const row = this.#store.get(handle);
    if (!row || row.environment !== authorized.environment || !row.verified) {
      return error(404, "unknown_handle");
    }
    if (row.vapid_key !== authorized.vapid_key) {
      return error(403, "vapid_key");
    }
    const h = this.#log.handle(handle);
    if (row.over_at !== null) {
      return error(410, "gone");
    }
    if (header(headers, "content-encoding")?.toLowerCase() !== "aes128gcm") {
      return error(415, "content_encoding");
    }
    const ttlHeader = header(headers, "ttl");
    const ttl = ttlHeader !== undefined && /^\d+$/.test(ttlHeader) ? Number(ttlHeader) : undefined;
    if (ttl === undefined) {
      return error(400, "ttl");
    }
    const urgency = header(headers, "urgency")?.toLowerCase() ?? "normal";
    if (!URGENCIES.includes(urgency)) {
      return error(400, "urgency");
    }
    if (body.length === 0) {
      return error(400, "empty");
    }
    const now = this.#now();
    const until = this.#backoff.get(handle);
    if (until !== undefined) {
      if (until > now) {
        return error(429, "throttled", { "retry-after": String(until - now) });
      }
      this.#backoff.delete(handle);
    }
    const payload = JSON.stringify({
      aps: { alert: FALLBACK_ALERT, "mutable-content": 1 },
      wp: base64Encode(body),
    });
    if (Buffer.byteLength(payload) > this.#c.maxEnvelopeBytes) {
      return error(413, "too_large");
    }
    const started = Date.now();
    let res: ApnsResponse;
    try {
      res = await this.#apns.send({
        environment: row.environment,
        deviceToken: row.device_token,
        headers: {
          "apns-push-type": "alert",
          "apns-topic": this.#c.apns?.topic ?? "",
          "apns-expiration": ttl === 0 ? "0" : String(now + ttl),
          "apns-priority": urgency === "high" ? "10" : "5",
        },
        payload,
      });
    } catch {
      this.#log.warn("apns unreachable", { handle: h });
      return error(503, "vendor_unavailable", { "retry-after": "30" });
    }
    const out = this.#map(row, res, now);
    this.#log.info("delivery", {
      handle: h,
      env: row.environment,
      status: out.status,
      code: res.status,
      ...(res.reason ? { reason: res.reason } : {}),
      ms: Date.now() - started,
    });
    return out;
  }

  /** GUIDE §3 response mapping. */
  #map(row: HandleRow, res: ApnsResponse, now: number): BridgeResult {
    if (res.status === 200) {
      this.#store.used(row.handle, now);
      const id = res.apnsId ?? randomId(96);
      return {
        status: 201,
        headers: { location: `${this.endpointOf(row)}/m/${encodeURIComponent(id)}` },
      };
    }
    if (res.status === 410 || (res.status === 400 && res.reason === "BadDeviceToken")) {
      if (res.goneAt !== undefined && res.goneAt < row.token_at) {
        // The app got this device token again after APNs last knew it as invalid.
        return error(503, "token_changed", { "retry-after": "300" });
      }
      // Only gone if the token APNs rejected is still the handle's mapping.
      return this.#store.phoneGone(row.handle, row.token_rev, now)
        ? error(410, "gone")
        : error(503, "token_changed", { "retry-after": "1" });
    }
    if (res.status === 413) {
      return error(413, "too_large");
    }
    if (res.status === 429) {
      if (res.reason === "TooManyProviderTokenUpdates") {
        return error(503, "vendor_unavailable", { "retry-after": String(res.retryAfter ?? 60) });
      }
      const wait = res.retryAfter ?? 60;
      this.#backoff.set(row.handle, now + wait);
      return error(429, "throttled", { "retry-after": String(wait) });
    }
    if (res.status >= 500) {
      return error(503, "vendor_unavailable", { "retry-after": String(res.retryAfter ?? 30) });
    }
    // Other 400s (DeviceTokenNotForTopic, …) and configuration failures (403, 404) are the
    // bridge's problem, not a VAPID key mismatch: 502 so the gateway does not read them as one.
    return error(502, "vendor_rejected");
  }

  /** Takes away handles that have had their time (`HandleStore.sweep`); run every few minutes. */
  sweep(): void {
    const now = this.#now();
    try {
      for (const [reason, count] of Object.entries(this.#store.sweep(now))) {
        if (count > 0) {
          this.#log.info("handles over", { reason, count });
        }
      }
    } catch (e) {
      this.#log.error("sweep failed", { error: e instanceof Error ? e.name : "unknown" });
    }
    for (const [handle, until] of this.#backoff) {
      if (until <= now) {
        this.#backoff.delete(handle);
      }
    }
  }
}
