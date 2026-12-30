/**
 * Bridge core, independent of the HTTP server: handle issuance bound to one gateway VAPID key,
 * `bridge_proof` issuance, and blind Web Push → APNs forwarding with the GUIDE §3 response
 * mapping. The bridge never sees plaintext: it forwards the `aes128gcm` body as base64.
 */
import { timingSafeEqual } from "node:crypto";
import {
  type BridgeProof,
  type BridgeProofInput,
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
import { envelope } from "./envelope.ts";
import { Allowance, clientKey } from "./limits.ts";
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

/**
 * The one answer to a delivery that is not signed with the key of a handle that works: whether
 * the handle exists is nobody else's business.
 */
const NOT_THE_KEY: BridgeResult = {
  status: 401,
  headers: { "www-authenticate": "vapid" },
  body: { error: "vapid", message: "not signed with the key of a handle this bridge knows" },
};

/** Possession check: lifetime of a challenge code and wrong answers before it is dropped. */
export const CHALLENGE_TTL_SECONDS = 600;
export const CHALLENGE_MAX_ATTEMPTS = 5;

/** What Apple says when it is the device token it does not take; `410` is one more. */
const ABOUT_THE_TOKEN = ["BadDeviceToken", "DeviceTokenNotForTopic", "TooManyRequests"];

/** The longest APNs keeps a push for a phone that is off. */
const APNS_KEEPS_SECONDS = 30 * 86400;

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "unknown");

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

/** What the app wants a proof for. */
type ProofInput = Pick<BridgeProofInput, "recipient" | "version" | "p256dh">;

/**
 * Version 2 when the app gives only a hash of the account (`recipient_hash`), else version 1. With
 * both it would name the account the hash is there to hide, so that is a mistake of the app.
 */
const proofInput = (b: Record<string, unknown>): ProofInput | undefined => {
  const { recipient, recipient_hash: hash, p256dh } = b;
  if (!isP256Point(p256dh)) {
    return undefined;
  }
  if (hash === undefined) {
    return isLowerHex(recipient, 32) ? { recipient, version: 1, p256dh } : undefined;
  }
  return recipient === undefined && isLowerHex(hash, 32)
    ? { recipient: hash, version: 2, p256dh }
    : undefined;
};

export const safeEqual = (a: string, b: string): boolean => {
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
  readonly #byAddress: Allowance;
  readonly #byDevice: Allowance;
  readonly #byAddressAndDevice: Allowance;
  readonly #byMinute: Allowance;
  /** How long Apple took for the last code. */
  #codeMs = 0;

  constructor(d: BridgeDeps) {
    this.#c = d.config;
    this.#store = d.store;
    this.#apns = d.apns;
    this.#log = d.log;
    this.#now = d.now ?? unixNow;
    this.pubkey = getPublicKey(d.config.secretKey);
    const l = d.config.limits;
    this.#byAddress = new Allowance(l.handlesPerAddressHour, 3600);
    this.#byDevice = new Allowance(l.codesPerDeviceHour, 3600);
    this.#byAddressAndDevice = new Allowance(l.codesPerDeviceHour, 3600);
    this.#byMinute = new Allowance(l.codesPerMinute, 60);
  }

  /** `/.well-known/nostr-push-bridge.json`: current and previous signing keys. */
  keyDocument(): { pubkeys: string[] } {
    return { pubkeys: [this.pubkey, ...this.#c.previousPubkeys.filter((p) => p !== this.pubkey)] };
  }

  /**
   * `/healthz`: whether the bridge can do its work, which takes a table it can write and a key for
   * at least one environment. It does not ask Apple: a key that Apple refuses shows in the log
   * and the metrics.
   */
  health(): BridgeResult {
    const database = this.#store.writable();
    const keys = {
      production: this.#c.apns?.keys.production !== undefined,
      sandbox: this.#c.apns?.keys.sandbox !== undefined,
    };
    const ok = database && (keys.production || keys.sandbox);
    return { status: ok ? 200 : 503, body: { ok, database, keys } };
  }

  endpointOf(row: Pick<HandleRow, "environment" | "handle">): string {
    return `${this.#c.origin}/v1/apns/${row.environment}/${row.handle}`;
  }

  #proof(row: HandleRow, wanted: ProofInput): BridgeProof {
    return signBridgeProof(
      {
        ...wanted,
        endpoint: this.endpointOf(row),
        vapidPublicKey: row.vapid_key,
        expiresAt: this.#now() + this.#c.proofTtlSeconds,
      },
      this.#c.secretKey,
    );
  }

  #appAuthorized(authorization: string | undefined): boolean {
    const expected = this.#c.appAuthToken;
    return (
      expected === "" ||
      (authorization?.startsWith("Bearer ") === true && safeEqual(authorization.slice(7), expected))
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
   * Whether a code may go to `deviceToken` for a caller at `address`. Beyond the limits it is
   * `429`, but one for the device token is told only for what this address asked for itself:
   * otherwise a stranger who knows the token could see that its phone was here. When others used
   * it up the answer is "quiet": everything goes on as usual, and no push is sent.
   */
  #admit(address: string, deviceToken: string): "send" | "quiet" | BridgeResult {
    const now = this.#now();
    const client = clientKey(address);
    const both = `${client} ${deviceToken}`;
    for (const [reason, allowance, key] of [
      ["address", this.#byAddress, client],
      ["device", this.#byAddressAndDevice, both],
      ["bridge", this.#byMinute, ""],
    ] as const) {
      const wait = allowance.wait(key, now);
      if (wait > 0) {
        this.#log.info("registration refused", { status: 429, reason });
        return error(429, "rate", { "retry-after": String(wait) });
      }
    }
    this.#byAddress.take(client, now);
    this.#byAddressAndDevice.take(both, now);
    this.#byMinute.take("", now);
    if (this.#byDevice.wait(deviceToken, now) > 0) {
      this.#log.info("no code sent", { reason: "device" });
      return "quiet";
    }
    this.#byDevice.take(deviceToken, now);
    return "send";
  }

  /**
   * Apple did not take the code, so the phone may ask again. The address gets its place back too,
   * unless Apple's answer was about the device token: invented ones are what its limit is for.
   */
  #giveBack(address: string, deviceToken: string, res?: ApnsResponse): void {
    const client = clientKey(address);
    this.#byDevice.giveBack(deviceToken);
    this.#byAddressAndDevice.giveBack(`${client} ${deviceToken}`);
    if (res?.status !== 410 && !ABOUT_THE_TOKEN.includes(res?.reason ?? "")) {
      this.#byAddress.giveBack(client);
    }
  }

  /**
   * Device-possession check: a background (silent) push carrying a one-time code goes to
   * `deviceToken`; only an app instance that receives it can complete `verify`. A background
   * push shows nothing, so an unverified token never sees an alert from this bridge.
   */
  async #challenge(
    row: Pick<HandleRow, "handle" | "environment">,
    address: string,
    deviceToken: string,
    admitted: "send" | "quiet",
  ): Promise<BridgeResult | undefined> {
    if (admitted === "quiet") {
      // An answer that comes sooner than the others would tell what it keeps back. A code that
      // is on its way for this handle stays good.
      await new Promise((done) => setTimeout(done, this.#codeMs));
      return undefined;
    }
    const code = randomId(128);
    this.#store.setChallenge(
      row.handle,
      deviceToken,
      hashSecret(code),
      this.#now() + CHALLENGE_TTL_SECONDS,
    );
    const started = performance.now();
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
    } catch (e) {
      this.#giveBack(address, deviceToken);
      this.#unreachable("code", row, e);
      return error(503, "vendor_unavailable", { "retry-after": "30" });
    }
    const ms = performance.now() - started;
    if (res.status === 200) {
      this.#codeMs = ms;
      return undefined;
    }
    this.#giveBack(address, deviceToken, res);
    const out =
      res.status === 410 || (res.status === 400 && res.reason === "BadDeviceToken")
        ? error(400, "device_token")
        : res.status >= 500 || res.status === 429
          ? error(503, "vendor_unavailable", { "retry-after": String(res.retryAfter ?? 30) })
          : error(502, "vendor_rejected");
    this.#answered("code", row, res, out.status, ms);
    return out;
  }

  /** A line for what Apple answered to a push (`delivery`) or a code. */
  #answered(
    what: "delivery" | "code",
    row: Pick<HandleRow, "handle" | "environment">,
    res: ApnsResponse,
    status: number,
    ms: number,
  ): void {
    // 502: Apple refuses the bridge itself, and nothing gets through until somebody looks.
    this.#log[status === 502 ? "error" : "info"](what, {
      handle: this.#log.handle(row.handle),
      env: row.environment,
      status,
      code: res.status,
      ...(res.reason ? { reason: res.reason } : {}),
      ms: Math.round(ms),
    });
  }

  #unreachable(
    what: "delivery" | "code",
    row: Pick<HandleRow, "handle" | "environment">,
    e: unknown,
  ): void {
    // The stream only says that it was cancelled; its cause is what happened to the connection.
    const code = (((e as Error).cause ?? e) as { code?: unknown }).code;
    this.#log.warn(what, {
      handle: this.#log.handle(row.handle),
      env: row.environment,
      status: 503,
      reason: typeof code === "string" ? code : "no answer",
    });
  }

  /**
   * App → bridge: issue a handle bound to one gateway VAPID key. Anybody may ask; the app then
   * proves that it receives pushes on the device token (`verify`) before the handle forwards
   * anything or a `bridge_proof` is issued. An attestation of the app (App Attest) would be
   * checked here, in place of `#appAuthorized`.
   */
  async issueHandle(
    authorization: string | undefined,
    body: unknown,
    address: string,
  ): Promise<BridgeResult> {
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
    const deviceToken = b.device_token.toLowerCase();
    const admitted = this.#admit(address, deviceToken);
    if (typeof admitted !== "string") {
      return admitted;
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
    const failed = await this.#challenge(row, address, deviceToken, admitted);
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
   * handle to its pending device token. With `recipient_hash` (or `recipient`) and `p256dh` the
   * answer carries a `bridge_proof` (the app uses it for a create, or a re-create after a gateway
   * saw `410`).
   */
  verify(handle: string, authorization: string | undefined, body: unknown): BridgeResult {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row;
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const wantsProof = [b.recipient, b.recipient_hash, b.p256dh].some((v) => v !== undefined);
    const wanted = proofInput(b);
    if (wantsProof && !wanted) {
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
    // Counted only now: before, the number would tell strangers that the device token is known.
    // The code stays good for the app to revoke another handle and send it again.
    const deviceToken = row.pending_token as string;
    const max = this.#c.limits.handlesPerDevice;
    if (this.#store.countOther(handle, row.environment, deviceToken) >= max) {
      const message = `this phone has ${max} handles: revoke one it no longer needs`;
      return error(429, "limit", { "retry-after": "3600" }, message);
    }
    this.#store.completeChallenge(handle, this.#now());
    this.#backoff.delete(handle);
    const fresh = this.#store.get(handle) as HandleRow;
    this.#log.info("handle verified", { handle: this.#log.handle(handle) });
    return {
      status: 200,
      body: {
        endpoint: this.endpointOf(fresh),
        ...(wanted ? { bridge_proof: this.#proof(fresh, wanted) } : {}),
      },
    };
  }

  /**
   * App → bridge: a fresh proof for one account (the VAPID key stays bound), which the app names by
   * a hash or, for a gateway that knows only version 1, by its pubkey.
   */
  issueProof(handle: string, authorization: string | undefined, body: unknown): BridgeResult {
    const row = this.#owned(handle, authorization);
    if (!("handle" in row)) {
      return row;
    }
    if (!row.verified || row.over_at !== null) {
      return error(409, "unverified");
    }
    const wanted = proofInput((body ?? {}) as Record<string, unknown>);
    if (!wanted) {
      return error(400, "proof_input");
    }
    return {
      status: 200,
      body: {
        endpoint: this.endpointOf(row),
        bridge_proof: this.#proof(row, wanted),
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
    address: string,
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
    const admitted = this.#admit(address, token);
    if (typeof admitted !== "string") {
      return admitted;
    }
    const failed = await this.#challenge(row, address, token, admitted);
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
   * and verified handle, bound key. Returns the handle row, or the one answer to all others.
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
      return NOT_THE_KEY;
    }
    const row = this.#store.get(handle);
    return row?.verified &&
      row.environment === environment &&
      row.vapid_key === canonicalBase64url(auth.key)
      ? row
      : NOT_THE_KEY;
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
    if (!row) {
      return NOT_THE_KEY;
    }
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
    const payload = envelope(this.#c.alert, body);
    if (Buffer.byteLength(payload) > this.#c.maxEnvelopeBytes) {
      return error(413, "too_large");
    }
    const started = performance.now();
    let res: ApnsResponse;
    try {
      res = await this.#apns.send({
        environment: row.environment,
        deviceToken: row.device_token,
        headers: {
          "apns-push-type": "alert",
          "apns-topic": this.#c.apns?.topic ?? "",
          "apns-expiration": ttl === 0 ? "0" : String(now + Math.min(ttl, APNS_KEEPS_SECONDS)),
          "apns-priority": urgency === "high" ? "10" : "5",
        },
        payload,
      });
    } catch (e) {
      this.#unreachable("delivery", row, e);
      return error(503, "vendor_unavailable", { "retry-after": "30" });
    }
    const out = this.#map(row, res, now);
    this.#answered("delivery", row, res, out.status, performance.now() - started);
    return out;
  }

  /** GUIDE §3 response mapping. */
  #map(row: HandleRow, res: ApnsResponse, now: number): BridgeResult {
    if (res.status === 200) {
      try {
        this.#store.used(row.handle, now);
      } catch (e) {
        // A full disk, for one. Apple has the push: any other answer would bring it again.
        this.#log.error("could not note a delivery", { error: errorName(e) });
      }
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
    if (res.status >= 500 || res.reason === "IdleTimeout") {
      return error(503, "vendor_unavailable", { "retry-after": String(res.retryAfter ?? 30) });
    }
    // Other 400s (DeviceTokenNotForTopic, …) and configuration failures (403, 404, 405) are the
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
      this.#log.error("sweep failed", { error: errorName(e) });
    }
    for (const [handle, until] of this.#backoff) {
      if (until <= now) {
        this.#backoff.delete(handle);
      }
    }
  }
}
