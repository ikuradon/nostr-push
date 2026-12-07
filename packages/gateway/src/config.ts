/** Gateway configuration. Everything secret comes from the environment; see `.env.example`. */
import {
  base64urlDecode,
  base64urlEncode,
  type GatewayLimits,
  getPublicKey,
  hexToBytes,
  normalizeRelayUrl,
  type PushOrigin,
} from "@nostr-push/protocol";
import { checkDialUrl, RelayRefused } from "./relay/connection.ts";

export type MayReadMode =
  | { type: "deny" }
  | { type: "p-tag" }
  | { type: "command"; command: string };

export interface GatewayConfig {
  /** Public HTTPS origin (gateway identity), e.g. `https://push.example.com`. */
  origin: string;
  /** Path prefix of the API (`api` = origin + apiPath). */
  apiPath: string;
  listenHost: string;
  port: number;
  name: string;
  contact?: string;
  /** Gateway Nostr secret key (hex). Used for NIP-42 AUTH and as NIP-44 recipient. */
  secretKey: Uint8Array;
  pubkey: string;
  vapid: { publicKey: string; privateKey: string; subject: string };
  attachedRelays: string[];
  pushOrigins: PushOrigin[] | undefined;
  access: "open" | "closed";
  /** Pubkeys approved when `access` is `closed`. */
  approvedPubkeys: Set<string>;
  limits: Required<GatewayLimits>;
  dbPath: string;
  mayRead: MayReadMode;
  /** Public kinds also read on the privileged connection (mixed-ACL kinds). */
  privilegedPublicKinds: number[];
  /** Salt for hashing pubkeys in logs. */
  logSalt: string;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Development and tests only: allow `http:` endpoints and private addresses. */
  allowInsecureEndpoints: boolean;
  /**
   * Operator exception for a colocated attached relay: allow `ws:` and private addresses for
   * relay connections. Off by default (relays need `wss:` and a public address).
   */
  allowPrivateRelays: boolean;
  /**
   * Socket target per attached relay (normalized canonical URL → dial URL), for a relay the
   * gateway reaches on an internal network. The canonical URL stays the relay's identity
   * (AUTH `relay` tag, checkpoints, diagnostics, metrics, logs); the dial URL is only where
   * the socket goes. Trusted operator configuration: it may be private, and `ws:` only to
   * private addresses. Never logged.
   */
  relayDialUrls: Record<string, string>;
  /** Behind a reverse proxy: take the client address from the last `X-Forwarded-For` hop. */
  trustProxy: boolean;
  timing: GatewayTiming;
}

export interface GatewayTiming {
  /** Clock margin M (seconds). */
  marginSeconds: number;
  /** Seen-id retention R (seconds), > 2 days + 2M, at most 7 days. */
  seenRetentionSeconds: number;
  /** Liveness probe interval (seconds). */
  probeIntervalSeconds: number;
  /** REQ without EOSE/CLOSED within this time has failed (seconds). */
  reqTimeoutSeconds: number;
  /** Storm coalescing: pushes allowed per window, window length (seconds). */
  burstLimit: number;
  burstWindowSeconds: number;
  /** Send the expiring push this long before expiry (seconds). */
  expiringLeadSeconds: number;
  /** Maintenance loop interval (seconds). */
  maintenanceIntervalSeconds: number;
  /** Sender poll interval (milliseconds). */
  senderPollMs: number;
  /** Anonymous readability lookup timeout (milliseconds). */
  anonymousFetchTimeoutMs: number;
}

export const DEFAULT_TIMING: GatewayTiming = {
  marginSeconds: 3600,
  seenRetentionSeconds: 4 * 86400,
  probeIntervalSeconds: 60,
  reqTimeoutSeconds: 15,
  burstLimit: 3,
  burstWindowSeconds: 60,
  expiringLeadSeconds: 36 * 3600,
  maintenanceIntervalSeconds: 60,
  senderPollMs: 250,
  anonymousFetchTimeoutMs: 3000,
};

export const DEFAULT_LIMITS: Required<GatewayLimits> = {
  max_subscriptions_per_pubkey: 10,
  max_expiry_seconds: 30 * 86400,
  max_extra_relays: 0,
  max_payload_bytes: 2400,
  max_mute_entries: 2000,
  max_suppress_ids: 50,
  max_body_bytes: 524288,
};

const required = (env: Record<string, string | undefined>, name: string): string => {
  const v = env[name];
  if (!v) {
    throw new Error(`${name} is required`);
  }
  return v;
};

const list = (v: string | undefined): string[] =>
  (v ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const int = (v: string | undefined, fallback: number): number => {
  if (v === undefined || v === "") {
    return fallback;
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`invalid integer ${v}`);
  }
  return n;
};

const parseMayRead = (v: string | undefined): MayReadMode => {
  if (!v || v === "deny") {
    return { type: "deny" };
  }
  if (v === "p-tag") {
    return { type: "p-tag" };
  }
  if (v.startsWith("command:")) {
    return { type: "command", command: v.slice("command:".length) };
  }
  throw new Error("MAY_READ must be deny, p-tag or command:<path>");
};

/**
 * Validates dial URLs: each key must be an attached relay with a `wss:` canonical URL (its
 * public identity), each value a valid dial URL. Errors name the relay, never the dial URL.
 */
const dialUrls = (
  raw: Record<string, string>,
  attached: readonly string[],
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [canonical, dial] of Object.entries(raw)) {
    let key: string | undefined;
    try {
      key = normalizeRelayUrl(canonical);
    } catch {
      key = undefined;
    }
    if (key === undefined || !attached.includes(key)) {
      // Not echoed: a reversed entry would put the dial URL in the message.
      throw new Error("RELAY_DIAL_URLS: a key is not one of ATTACHED_RELAYS");
    }
    if (new URL(key).protocol !== "wss:") {
      throw new Error(`RELAY_DIAL_URLS: the canonical URL ${key} must be wss:`);
    }
    if (key in out) {
      throw new Error(`RELAY_DIAL_URLS: ${key} is listed twice`);
    }
    if (typeof dial !== "string") {
      throw new Error(`RELAY_DIAL_URLS: the dial URL for ${key} must be a string`);
    }
    try {
      checkDialUrl(dial);
    } catch (e) {
      if (e instanceof RelayRefused) {
        throw new Error(`RELAY_DIAL_URLS: dial URL for ${key}: ${e.message}`);
      }
      throw e;
    }
    out[key] = dial;
  }
  return out;
};

const parseDialUrls = (v: string | undefined): Record<string, string> => {
  if (!v) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("RELAY_DIAL_URLS must be a JSON object of attached relay URL → dial URL");
  }
  return parsed as Record<string, string>;
};

/** Decodes a VAPID key given as base64url (`=` padding tolerated). */
const vapidKeyBytes = (key: string, which: "public" | "private"): Uint8Array => {
  try {
    return base64urlDecode(key);
  } catch {
    throw new Error(
      `VAPID ${which} key must be base64url (A-Z a-z 0-9 - _, padding optional), not standard base64`,
    );
  }
};

export interface ConfigInput extends Partial<Omit<GatewayConfig, "timing" | "limits">> {
  timing?: Partial<GatewayTiming>;
  limits?: Partial<GatewayLimits>;
}

/** Builds a config from explicit values (tests, embedding). */
export const makeConfig = (
  c: ConfigInput & {
    origin: string;
    secretKey: Uint8Array;
    vapid: GatewayConfig["vapid"];
    attachedRelays: string[];
  },
): GatewayConfig => {
  const origin = new URL(c.origin).origin;
  const vapidBytes = vapidKeyBytes(c.vapid.publicKey, "public");
  if (vapidBytes.length !== 65 || vapidBytes[0] !== 4) {
    throw new Error("VAPID public key must be a 65-byte uncompressed P-256 point");
  }
  const vapidPrivate = vapidKeyBytes(c.vapid.privateKey, "private");
  if (vapidPrivate.length !== 32) {
    throw new Error("VAPID private key must be 32 bytes");
  }
  // The NIP's wire form is unpadded base64url: a padded key is accepted and published unpadded.
  const vapid = {
    ...c.vapid,
    publicKey: base64urlEncode(vapidBytes),
    privateKey: base64urlEncode(vapidPrivate),
  };
  if (!/^(mailto:|https:)/.test(c.vapid.subject)) {
    throw new Error("VAPID subject must be a mailto: or https: URI");
  }
  if (c.attachedRelays.length === 0) {
    throw new Error("at least one attached relay is required (relay-attached mode)");
  }
  const attachedRelays = c.attachedRelays.map((u) => normalizeRelayUrl(u));
  const relayDialUrls = dialUrls(c.relayDialUrls ?? {}, attachedRelays);
  const timing = { ...DEFAULT_TIMING, ...c.timing };
  const limits = { ...DEFAULT_LIMITS, ...c.limits };
  if (limits.max_body_bytes < 524288) {
    throw new Error("max_body_bytes should be at least 524288");
  }
  // One aes128gcm record of rs 4096: padded plaintext + 16-byte tag must stay below rs.
  if (limits.max_payload_bytes > 4079 || limits.max_payload_bytes < 256) {
    throw new Error("max_payload_bytes must be between 256 and 4079");
  }
  return {
    origin,
    apiPath: c.apiPath ?? "/v1",
    listenHost: c.listenHost ?? "0.0.0.0",
    port: c.port ?? 8080,
    name: c.name ?? "Nostr Push Gateway",
    ...(c.contact ? { contact: c.contact } : {}),
    secretKey: c.secretKey,
    pubkey: getPublicKey(c.secretKey),
    vapid,
    attachedRelays,
    pushOrigins: c.pushOrigins,
    access: c.access ?? "open",
    approvedPubkeys: c.approvedPubkeys ?? new Set(),
    limits,
    dbPath: c.dbPath ?? ":memory:",
    mayRead: c.mayRead ?? { type: "deny" },
    privilegedPublicKinds: c.privilegedPublicKinds ?? [],
    logSalt: c.logSalt ?? "",
    logLevel: c.logLevel ?? "info",
    allowInsecureEndpoints: c.allowInsecureEndpoints ?? false,
    allowPrivateRelays: c.allowPrivateRelays ?? false,
    relayDialUrls,
    trustProxy: c.trustProxy ?? false,
    timing,
  };
};

/** Pubkey hashes in logs are only as private as the salt: require a real one. */
const logSalt = (v: string | undefined): string => {
  if (!v || v.length < 16) {
    throw new Error("LOG_SALT is required (at least 16 random characters)");
  }
  return v;
};

/** Reads the configuration from environment variables. */
export const loadConfig = (
  env: Record<string, string | undefined> = process.env,
): GatewayConfig => {
  const pushOrigins = env.PUSH_ORIGINS ? (JSON.parse(env.PUSH_ORIGINS) as PushOrigin[]) : undefined;
  const contact = env.GATEWAY_CONTACT;
  return makeConfig({
    origin: required(env, "GATEWAY_ORIGIN"),
    apiPath: env.GATEWAY_API_PATH ?? "/v1",
    listenHost: env.LISTEN_HOST ?? "0.0.0.0",
    port: int(env.PORT, 8080),
    name: env.GATEWAY_NAME ?? "Nostr Push Gateway",
    ...(contact ? { contact } : {}),
    secretKey: hexToBytes(required(env, "GATEWAY_SECRET_KEY")),
    vapid: {
      publicKey: required(env, "VAPID_PUBLIC_KEY"),
      privateKey: required(env, "VAPID_PRIVATE_KEY"),
      subject: required(env, "VAPID_SUBJECT"),
    },
    attachedRelays: list(required(env, "ATTACHED_RELAYS")),
    pushOrigins,
    access: env.ACCESS === "closed" ? "closed" : "open",
    approvedPubkeys: new Set(list(env.APPROVED_PUBKEYS)),
    limits: {
      max_subscriptions_per_pubkey: int(env.MAX_SUBSCRIPTIONS_PER_PUBKEY, 10),
      max_expiry_seconds: int(env.MAX_EXPIRY_SECONDS, 30 * 86400),
      max_payload_bytes: int(env.MAX_PAYLOAD_BYTES, 2400),
      max_body_bytes: int(env.MAX_BODY_BYTES, 524288),
    },
    dbPath: env.DB_PATH ?? "nostr-push.sqlite",
    mayRead: parseMayRead(env.MAY_READ),
    privilegedPublicKinds: list(env.PRIVILEGED_PUBLIC_KINDS).map((k) => int(k, 0)),
    logSalt: logSalt(env.LOG_SALT),
    logLevel: (env.LOG_LEVEL as GatewayConfig["logLevel"]) ?? "info",
    allowInsecureEndpoints: env.ALLOW_INSECURE_ENDPOINTS === "1",
    allowPrivateRelays: env.ALLOW_PRIVATE_RELAYS === "1",
    relayDialUrls: parseDialUrls(env.RELAY_DIAL_URLS),
    trustProxy: env.TRUST_PROXY === "1",
  });
};
