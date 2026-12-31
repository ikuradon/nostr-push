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
import { ownerPubkey, personal } from "./personal.ts";
import { type BlockedRelays, blockedRelays, isBlocked } from "./relay/blocked.ts";
import { checkDialUrl, checkRelayUrl, RelayRefused } from "./relay/connection.ts";
import { LIMIT_FIELDS, LIMIT_RANGES, type LimitField, type LimitValues } from "./relay/planner.ts";
import { VERSION } from "./version.ts";

/** Where the database lies unless `DB_PATH` says otherwise. */
export const DEFAULT_DB_PATH = "nostr-push.sqlite";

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
  /**
   * Gateway Nostr secret key (hex). Used for NIP-42 AUTH and as the NIP-44 recipient of
   * private mutes. Never logged.
   */
  secretKey: Uint8Array;
  pubkey: string;
  vapid: { publicKey: string; privateKey: string; subject: string };
  attachedRelays: string[];
  pushOrigins: PushOrigin[] | undefined;
  /**
   * `ACCEPT_BRIDGES`: also take a bridge that `pushOrigins` does not name, if it serves a key
   * document and the proof holds (NIP-WP "Bridges"). Off by default.
   */
  acceptBridges: boolean;
  /**
   * `ZAPS`: offer the `zap` category. For it the gateway loads the document of a user's lightning
   * address, from a host this user names (NIP-WP "Zaps"). Off by default, but for a personal gateway.
   */
  zaps: boolean;
  /**
   * `POSTS`: offer the `post` category. For it the gateway asks its relays for posts of people whom its
   * users name (NIP-WP "Posts of chosen people"). Off by default, but for a personal gateway.
   */
  posts: boolean;
  /** `MAX_AUTHORS_TOTAL`: names on the lists for `post` of all registrations together (0: no cap). */
  maxAuthorsTotal: number;
  /** Hosts, each with all below it, whose endpoints are refused unless `pushOrigins` names them. */
  refusedHosts: string[];
  /** Activation pushes of an hour that may be unanswered at one bridge nobody listed. */
  maxPendingPerBridge: number;
  access: "open" | "closed";
  /** Pubkeys approved when `access` is `closed`. */
  approvedPubkeys: Set<string>;
  limits: Required<GatewayLimits>;
  /** Operator capacity, not advertised (0: no cap). See `Capacity`. */
  capacity: Capacity;
  /** HTTP requests per minute per client (IPv4 address or IPv6 /64), every route. */
  rateLimitPerMinute: number;
  dbPath: string;
  mayRead: MayReadMode;
  /**
   * DM notifications (the `dm` category, the privileged DM REQs). Off unless the gateway can
   * read DMs: by default on exactly when `mayRead` is not `deny`, since a gateway that may read
   * nothing for a recipient can never notify a DM. When off, `dm` is not advertised (requests
   * that ask for it get `400 preference`), no DM REQ is sent, and without
   * `privilegedPublicKinds` no privileged connection is opened at all.
   */
  dm: boolean;
  /** Public kinds also read on the privileged connection (mixed-ACL kinds). */
  privilegedPublicKinds: number[];
  /**
   * Private mutes (NIP-WP "Mutes"): advertised and applied only when on (`PRIVATE_MUTES=1`,
   * default off). The operator can read them. Turning it off stops applying them and keeps
   * stored payloads (`nostr-push-admin clear-private-mutes` purges them).
   */
  privateMutes: boolean;
  /**
   * `METRICS_TOKEN`: when set, `GET /metrics` needs `Authorization: Bearer <token>`. Required
   * with private mutes: delivery counters on a quiet gateway can reveal a mute decision. A personal
   * gateway shows none without it: its counters say when its one person gets something.
   */
  metricsToken: string | null;
  /**
   * `ACCEPT_NIP9A`: relays may call the gateway with events for its users (NIP-9A). Off by
   * default. Turned off again, the callbacks issued so far answer `503` and count when it is
   * back on.
   */
  acceptNip9a: boolean;
  /**
   * `WATCH_EXTERNAL`: also read relays the gateway does not belong to, for the registrations whose
   * client asks for it (`nip65_read`, `fallback`; GUIDE §1.14). Off by default.
   */
  watchExternal: boolean;
  /** Relays read for every registration with `fallback` on. Without `watchExternal` unused. */
  fallbackRelays: string[];
  /** Outside relays open at once. */
  maxExternalRelays: number;
  /**
   * `EXTERNAL_DM`: offer `dm_relays`, and with it the `dm` category on outside relays. Off by
   * default: most relays show closed messages to nobody who has not signed in.
   */
  externalDm: boolean;
  /**
   * `OPERATOR_CONTACT`, else `contact`: whom the operator of an outside relay can reach. It stands in
   * the user agent and on the page at the origin; `watchExternal` needs it.
   */
  operatorContact: string | undefined;
  /**
   * Sent to every relay with `watchExternal`: who asks, and where to complain. Without it nothing is
   * sent, as ever.
   */
  userAgent: string | undefined;
  /** `BLOCKED_RELAYS`: never asked, whoever names them. */
  blockedRelays: BlockedRelays;
  /** Bounds at relays that did not ask for the gateway. */
  guest: GuestBounds;
  /**
   * New subscriptions in an hour from one client (IPv4 address or IPv6 /64) and for one push origin;
   * more get `429 rate`. 0 means no bound, the default without `watchExternal`.
   */
  createsPerHour: { perClient: number; perPushOrigin: number };
  /**
   * `MODE=personal` with `OWNER`: the pubkey of the one person this gateway is for, as whom it may
   * sign in at relays (GUIDE §1.15).
   */
  owner: string | undefined;
  /**
   * `OWNER_KEY_FILE`: where the owner's secret key lies, to sign in with. The key itself is in no
   * setting: `owner-key.ts` alone reads it.
   */
  ownerKeyFile: string | undefined;
  /**
   * `SIGNER_RELAYS`: where the owner's remote signer can meet this gateway, for an address the gateway
   * makes (`nostrconnect://`). The setup page proposes them, and none is used unless its reader agrees.
   */
  signerRelays: string[];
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
  /**
   * Behind a reverse proxy: take the client address from the last `X-Forwarded-For` hop, or from the
   * header of this name (in lower case).
   */
  trustProxy: boolean | string;
  timing: GatewayTiming;
  reqPlanning: ReqPlanning;
}

/**
 * Gateway-wide caps on stored subscriptions (every status: a `gone` one can be revived) and on
 * their distinct pubkeys. A create that would pass one gets `503 capacity` with `Retry-After`
 * (try later; not `429 limit`, which asks the client to delete its own); re-creates of a stored
 * endpoint and revivals are not new rows and always pass. 0 means no cap.
 */
export interface Capacity {
  maxSubscriptions: number;
  maxPubkeys: number;
}

/** What an outside relay is spared, and what it can do to the gateway (GUIDE §1.14). */
export interface GuestBounds {
  /** Connections to one host, and to one network address. */
  connectionsPerHost: number;
  /** `MAX_NEW_RELAYS_PER_HOUR`: names tried in an hour that never answered before. */
  newRelaysPerHour: number;
  eventsPerSecond: number;
  bytesPerSecond: number;
  /** Events in answers to questions that may come at once; then `eventsPerSecond` holds for them too. */
  answeredEvents: number;
  /** Bytes of one event. */
  eventBytes: number;
  /** A relay that brings more than that for so long is left (seconds). */
  floodSeconds: number;
}

export const DEFAULT_GUEST: GuestBounds = {
  connectionsPerHost: 5,
  newRelaysPerHour: 20,
  eventsPerSecond: 50,
  bytesPerSecond: 1_000_000,
  // Ten minutes' worth. Five missed posts for each of 3,000 people are half of it.
  answeredEvents: 30_000,
  eventBytes: 256 * 1024,
  floodSeconds: 60,
};

/** With `WATCH_EXTERNAL`, unless the operator says otherwise: a key costs nobody anything. */
const OPEN_TO_STRANGERS = {
  maxSubscriptions: 2000,
  createsPerHour: { perClient: 10, perPushOrigin: 300 },
};

/** How REQs are merged and split per relay (`relay/planner.ts`). */
export interface ReqPlanning {
  /** Window in which REQ changes are collected before they are sent (ms; 0: at once). */
  batchWindowMs: number;
  /** Distinct pubkeys per filter. */
  maxPubkeysPerFilter: number;
  /** Concurrent anonymous-read lookups per relay (further ones wait in a queue). */
  maxConcurrentLookups: number;
  /** Fetch each attached relay's NIP-11 document for its `limitation`. */
  nip11: boolean;
  /** NIP-11 fetch timeout (ms). */
  relayInfoTimeoutMs: number;
  /**
   * Operator limits with NIP-11 field names: `*` (fallback for every relay, below NIP-11) and
   * per attached relay (normalized URL; above NIP-11).
   */
  limits: Record<string, LimitValues>;
}

export const DEFAULT_REQ_PLANNING: ReqPlanning = {
  batchWindowMs: 250,
  maxPubkeysPerFilter: 100,
  maxConcurrentLookups: 4,
  nip11: true,
  relayInfoTimeoutMs: 5000,
  limits: {},
};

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
  /**
   * How long the connection for such a question to a relay that calls (NIP-9A) stays open after
   * the last one, and how long a relay that gave no answer is not asked again (milliseconds).
   */
  anonymousLingerMs: number;
  /** How long an outside relay stays connected after the last registration left it (seconds). */
  outsideLingerSeconds: number;
  /** How long a signer has to answer a challenge (seconds). */
  signerTimeoutSeconds: number;
  /** How long a person has for each step when they pair a signer (seconds). */
  pairingSeconds: number;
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
  anonymousLingerMs: 30000,
  outsideLingerSeconds: 600,
  signerTimeoutSeconds: 20,
  pairingSeconds: 300,
};

export const DEFAULT_LIMITS: Required<GatewayLimits> = {
  max_subscriptions_per_pubkey: 10,
  max_expiry_seconds: 30 * 86400,
  max_extra_relays: 0,
  max_payload_bytes: 2400,
  max_mute_entries: 2000,
  max_suppress_ids: 50,
  max_body_bytes: 524288,
  max_nip9a_relays: 10,
  max_read_relays: 6,
  max_authors: 50,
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

/** A number the operator set; otherwise the default stays. */
const given = <K extends string>(key: K, v: string | undefined): { [k in K]?: number } =>
  v === undefined || v === "" ? {} : ({ [key]: int(v, 0) } as { [k in K]?: number });

const flag = (name: string, v: string | undefined, fallback: boolean): boolean => {
  if (v === undefined || v === "") {
    return fallback;
  }
  if (v !== "0" && v !== "1") {
    throw new Error(`${name} must be 0 or 1`);
  }
  return v === "1";
};

const parseMayRead = (v: string | undefined): MayReadMode => {
  if (!v || v === "deny") {
    return { type: "deny" };
  }
  if (v === "p-tag") {
    return { type: "p-tag" };
  }
  if (v.startsWith("command:")) {
    const command = v.slice("command:".length);
    if (command.trim() === "") {
      // Not a read policy: it would count as one for DM_NOTIFICATIONS and fail every call.
      throw new Error("MAY_READ=command: needs a command path");
    }
    return { type: "command", command };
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

/**
 * Validates operator relay limits: keys `*` or a relay the operator names (normalized), values objects
 * of NIP-11 limitation fields with integers in `LIMIT_RANGES`.
 */
const relayLimits = (
  raw: Record<string, unknown>,
  /** The attached relays and the operator's fallback ones. */
  named: readonly string[],
): Record<string, LimitValues> => {
  const out: Record<string, LimitValues> = {};
  for (const [k, v] of Object.entries(raw)) {
    let key: string | undefined = k;
    if (k !== "*") {
      try {
        key = normalizeRelayUrl(k);
      } catch {
        key = undefined;
      }
      if (key === undefined || !named.includes(key)) {
        throw new Error(
          "RELAY_LIMITS: a key is neither * nor one of ATTACHED_RELAYS or FALLBACK_RELAYS",
        );
      }
    }
    if (key in out) {
      throw new Error(`RELAY_LIMITS: ${key} is listed twice`);
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw new Error(`RELAY_LIMITS: the value for ${key} must be an object`);
    }
    const values: LimitValues = {};
    for (const [f, n] of Object.entries(v)) {
      if (!(LIMIT_FIELDS as readonly string[]).includes(f)) {
        throw new Error(`RELAY_LIMITS: unknown field ${f} for ${key}`);
      }
      const [lo, hi] = LIMIT_RANGES[f as LimitField];
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < lo || n > hi) {
        throw new Error(`RELAY_LIMITS: ${f} for ${key} must be an integer from ${lo} to ${hi}`);
      }
      values[f as LimitField] = n;
    }
    out[key] = values;
  }
  return out;
};

const parseRelayLimits = (v: string | undefined): Record<string, unknown> => {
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
    throw new Error("RELAY_LIMITS must be a JSON object of * or attached relay URL → limits");
  }
  return parsed as Record<string, unknown>;
};

const reqPlanning = (
  c: Partial<Omit<ReqPlanning, "limits">> & { limits?: Record<string, unknown> },
  named: readonly string[],
): ReqPlanning => {
  const p = { ...DEFAULT_REQ_PLANNING, ...c };
  const check = (name: string, v: number, lo: number, hi: number) => {
    if (!Number.isSafeInteger(v) || v < lo || v > hi) {
      throw new Error(`${name} must be an integer from ${lo} to ${hi}`);
    }
  };
  check("REQ_BATCH_WINDOW_MS", p.batchWindowMs, 0, 60000);
  check("REQ_MAX_PUBKEYS_PER_FILTER", p.maxPubkeysPerFilter, 1, 10000);
  check("ANON_LOOKUP_CONCURRENCY", p.maxConcurrentLookups, 1, 1000);
  check("relayInfoTimeoutMs", p.relayInfoTimeoutMs, 1, 60000);
  return { ...p, limits: relayLimits(c.limits ?? {}, named) };
};

/** The operator's fallback relays, each once. Unlike attached ones they get no exceptions. */
const fallback = (relays: readonly string[], insecure: boolean): string[] => {
  const urls = relays.map((relay) => {
    try {
      const url = normalizeRelayUrl(relay);
      checkRelayUrl(url, insecure);
      return url;
    } catch (e) {
      throw new Error(`FALLBACK_RELAYS: ${relay}: ${e instanceof Error ? e.message : "refused"}`);
    }
  });
  return [...new Set(urls)];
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

/** A host name as it stands in a URL. */
const refusedHost = (name: string): string => {
  let u: URL | undefined;
  try {
    u = new URL(`https://${name}`);
  } catch {
    // The same message.
  }
  if (!u || u.href !== `https://${u.hostname}/` || u.hostname.includes("*")) {
    throw new Error("REFUSED_HOSTS takes host names (all below them are refused too)");
  }
  return u.hostname.replace(/\.$/, "");
};

/** The contact as it can stand in a header, in brackets. */
const contactOf = (contact: string | undefined): string | undefined => {
  if (contact !== undefined && !/^[!-'*-~][ -'*-~]*$/.test(contact)) {
    throw new Error("OPERATOR_CONTACT must be plain ASCII without brackets");
  }
  return contact;
};

export interface ConfigInput
  extends Partial<
    Omit<
      GatewayConfig,
      | "timing"
      | "limits"
      | "reqPlanning"
      | "capacity"
      | "guest"
      | "createsPerHour"
      | "blockedRelays"
      | "userAgent"
    >
  > {
  timing?: Partial<GatewayTiming>;
  guest?: Partial<GuestBounds>;
  createsPerHour?: Partial<GatewayConfig["createsPerHour"]>;
  blockedRelays?: string[];
  capacity?: Partial<Capacity>;
  limits?: Partial<GatewayLimits>;
  reqPlanning?: Partial<Omit<ReqPlanning, "limits">> & { limits?: Record<string, unknown> };
}

/** Builds a config from explicit values (tests, embedding). */
export const makeConfig = (
  input: ConfigInput & {
    origin: string;
    secretKey: Uint8Array;
    vapid: GatewayConfig["vapid"];
    attachedRelays: string[];
  },
): GatewayConfig => {
  const c = input.owner === undefined ? input : personal(input, input.owner);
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
  const acceptNip9a = c.acceptNip9a ?? false;
  const watchExternal = c.watchExternal ?? false;
  if (c.attachedRelays.length === 0 && !acceptNip9a && !watchExternal) {
    throw new Error("at least one attached relay is required (relay-attached mode)");
  }
  const attachedRelays = c.attachedRelays.map((u) => normalizeRelayUrl(u));
  const relayDialUrls = dialUrls(c.relayDialUrls ?? {}, attachedRelays);
  const timing = { ...DEFAULT_TIMING, ...c.timing };
  const maxExternalRelays = c.maxExternalRelays ?? 200;
  const fallbackRelays = watchExternal
    ? fallback(c.fallbackRelays ?? [], c.allowInsecureEndpoints ?? false)
    : [];
  if (!Number.isSafeInteger(maxExternalRelays) || maxExternalRelays < 1) {
    throw new Error("MAX_EXTERNAL_RELAYS must be a positive integer");
  }
  if (fallbackRelays.length > maxExternalRelays) {
    throw new Error("FALLBACK_RELAYS names more relays than MAX_EXTERNAL_RELAYS allows");
  }
  const operatorContact = watchExternal ? contactOf(c.operatorContact || c.contact) : undefined;
  if (watchExternal && operatorContact === undefined) {
    throw new Error(
      `${c.owner === undefined ? "WATCH_EXTERNAL=1" : "MODE=personal"} needs OPERATOR_CONTACT: whom the operator of a relay can write to`,
    );
  }
  // Only strangers would use a gateway that pushes anywhere.
  if (watchExternal && !c.pushOrigins && c.owner === undefined) {
    throw new Error("WATCH_EXTERNAL=1 needs PUSH_ORIGINS (without it every origin is accepted)");
  }
  const blocked = blockedRelays(c.blockedRelays ?? []);
  for (const url of [...attachedRelays, ...fallbackRelays]) {
    if (isBlocked(url, blocked)) {
      throw new Error(`BLOCKED_RELAYS names ${url}, which is an attached or a fallback relay`);
    }
  }
  const guest = { ...DEFAULT_GUEST, ...c.guest };
  const createsPerHour = {
    ...(watchExternal ? OPEN_TO_STRANGERS.createsPerHour : { perClient: 0, perPushOrigin: 0 }),
    ...c.createsPerHour,
  };
  for (const [name, v, least] of [
    ["MAX_NEW_RELAYS_PER_HOUR", guest.newRelaysPerHour, 1],
    ["MAX_CREATES_PER_CLIENT", createsPerHour.perClient, 0],
    ["MAX_CREATES_PER_PUSH_ORIGIN", createsPerHour.perPushOrigin, 0],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < least) {
      throw new Error(`${name} must be an integer of ${least} or more`);
    }
  }
  const planning = reqPlanning(c.reqPlanning ?? {}, [...attachedRelays, ...fallbackRelays]);
  const limits = { ...DEFAULT_LIMITS, ...c.limits };
  if (limits.max_body_bytes < 524288) {
    throw new Error("max_body_bytes should be at least 524288");
  }
  // One aes128gcm record of rs 4096: padded plaintext + 16-byte tag must stay below rs.
  if (limits.max_payload_bytes > 4079 || limits.max_payload_bytes < 256) {
    throw new Error("max_payload_bytes must be between 256 and 4079");
  }
  if (!Number.isSafeInteger(limits.max_read_relays) || limits.max_read_relays < 1) {
    throw new Error("MAX_READ_RELAYS must be a positive integer");
  }
  const capacity = {
    maxSubscriptions: watchExternal ? OPEN_TO_STRANGERS.maxSubscriptions : 0,
    maxPubkeys: 0,
    ...c.capacity,
  };
  const maxAuthorsTotal = c.maxAuthorsTotal ?? 10_000;
  const privateMutes = c.privateMutes ?? false;
  const metricsToken = c.metricsToken || null;
  if (metricsToken !== null && metricsToken.length < 16) {
    throw new Error("METRICS_TOKEN must be at least 16 characters");
  }
  if (privateMutes && metricsToken === null) {
    throw new Error("PRIVATE_MUTES=1 needs METRICS_TOKEN (metrics can reveal mute decisions)");
  }
  if (acceptNip9a && !origin.startsWith("https:") && !c.allowInsecureEndpoints) {
    throw new Error("ACCEPT_NIP9A=1 needs an https: GATEWAY_ORIGIN (relays call only https:)");
  }
  const acceptBridges = c.acceptBridges ?? false;
  if (acceptBridges && !c.pushOrigins) {
    throw new Error("ACCEPT_BRIDGES=1 needs PUSH_ORIGINS (without it every origin is accepted)");
  }
  const maxPendingPerBridge = c.maxPendingPerBridge ?? 300;
  if (!Number.isSafeInteger(maxPendingPerBridge) || maxPendingPerBridge < 1) {
    throw new Error("MAX_PENDING_PER_BRIDGE must be a positive integer");
  }
  const rateLimitPerMinute = c.rateLimitPerMinute ?? 600;
  if (!Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute < 1) {
    throw new Error("RATE_LIMIT_PER_MINUTE must be a positive integer");
  }
  for (const [name, v] of [
    ["MAX_SUBSCRIPTIONS_TOTAL", capacity.maxSubscriptions],
    ["MAX_PUBKEYS_TOTAL", capacity.maxPubkeys],
    ["MAX_AUTHORS_TOTAL", maxAuthorsTotal],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0) {
      throw new Error(`${name} must be a non-negative integer (0: no cap)`);
    }
  }
  const pubkey = getPublicKey(c.secretKey);
  if (c.owner === pubkey) {
    throw new Error("OWNER is the gateway itself: GATEWAY_SECRET_KEY has to be a key of its own");
  }
  return {
    origin,
    apiPath: c.apiPath ?? "/v1",
    listenHost: c.listenHost ?? "0.0.0.0",
    port: c.port ?? 8080,
    name: c.name ?? "Nostr Push Gateway",
    ...(c.contact ? { contact: c.contact } : {}),
    secretKey: c.secretKey,
    pubkey,
    vapid,
    attachedRelays,
    pushOrigins: c.pushOrigins,
    acceptBridges,
    zaps: c.zaps ?? c.owner !== undefined,
    posts: c.posts ?? c.owner !== undefined,
    maxAuthorsTotal,
    refusedHosts: (c.refusedHosts ?? []).map(refusedHost),
    maxPendingPerBridge,
    access: c.access ?? "open",
    approvedPubkeys: c.approvedPubkeys ?? new Set(),
    limits,
    capacity,
    rateLimitPerMinute,
    dbPath: c.dbPath ?? ":memory:",
    mayRead: c.mayRead ?? { type: "deny" },
    // Nothing could bring one without an attached relay or one that calls.
    dm:
      (attachedRelays.length > 0 || acceptNip9a) &&
      (c.dm ?? (c.mayRead ?? { type: "deny" }).type !== "deny"),
    privilegedPublicKinds: c.privilegedPublicKinds ?? [],
    privateMutes,
    metricsToken,
    acceptNip9a,
    watchExternal,
    fallbackRelays,
    maxExternalRelays,
    externalDm: watchExternal && (c.externalDm ?? false),
    operatorContact,
    userAgent: watchExternal
      ? `nostr-push-gateway/${VERSION} (+${origin}; ${operatorContact})`
      : undefined,
    blockedRelays: blocked,
    guest,
    createsPerHour,
    owner: c.owner,
    ownerKeyFile: c.ownerKeyFile,
    signerRelays: c.signerRelays ?? [],
    logSalt: c.logSalt ?? "",
    logLevel: c.logLevel ?? "info",
    allowInsecureEndpoints: c.allowInsecureEndpoints ?? false,
    allowPrivateRelays: c.allowPrivateRelays ?? false,
    relayDialUrls,
    trustProxy: c.trustProxy ?? false,
    timing,
    reqPlanning: planning,
  };
};

/** Pubkey hashes in logs are only as private as the salt: require a real one. */
const logSalt = (v: string | undefined): string => {
  if (!v || v.length < 16) {
    throw new Error("LOG_SALT is required (at least 16 random characters)");
  }
  return v;
};

/**
 * `DM_NOTIFICATIONS`: unset follows `MAY_READ` (off for `deny`), `0` turns DM notifications
 * off, `1` requires a read policy for attached relays (with `deny` no DM of theirs could ever be
 * delivered). A relay that calls the gateway has decided itself.
 */
const dmNotifications = (
  v: string | undefined,
  mayRead: MayReadMode,
  attached: boolean,
): boolean | undefined => {
  if (v === undefined || v === "") {
    return undefined;
  }
  const on = flag("DM_NOTIFICATIONS", v, false);
  if (on && attached && mayRead.type === "deny") {
    throw new Error("DM_NOTIFICATIONS=1 needs a read policy: MAY_READ=p-tag or command:<path>");
  }
  return on;
};

/** `MODE` and `OWNER`: the person a personal gateway is for. */
const ownerOf = (env: Record<string, string | undefined>): string | undefined => {
  if (env.MODE && env.MODE !== "personal") {
    throw new Error("MODE takes personal, or nothing");
  }
  if (!env.MODE) {
    for (const name of ["OWNER", "OWNER_KEY_FILE"]) {
      if (env[name]) {
        throw new Error(`${name} needs MODE=personal`);
      }
    }
    return undefined;
  }
  return ownerPubkey(required(env, "OWNER"));
};

/**
 * `GATEWAY_ORIGIN`. `$NAME` in it stands for that variable: a hosting platform chooses the address when
 * it makes the service, and tells the program so.
 */
export const originOf = (env: Record<string, string | undefined>): string =>
  new URL(
    required(env, "GATEWAY_ORIGIN").replace(/\$(\w+)/g, (_, name: string) => required(env, name)),
  ).origin;

/** `TRUST_PROXY`: 1, or the header in which a platform names the client. */
const trusted = (v = ""): boolean | string => (v.includes("-") ? v.toLowerCase() : v === "1");

/** `OPERATOR_CONTACT` where only a link will do, else the page that shows it. */
const contactLink = (env: Record<string, string | undefined>): string =>
  [env.OPERATOR_CONTACT, env.GATEWAY_CONTACT].find((c) => c && /^(mailto:|https:)/.test(c)) ??
  originOf(env);

/** Whether anything can bring direct messages: an attached relay, one that calls, or outside ones. */
export const offersDm = (c: Pick<GatewayConfig, "dm" | "externalDm">): boolean =>
  c.dm || c.externalDm;

/** Reads the configuration from environment variables. */
export const loadConfig = (
  env: Record<string, string | undefined> = process.env,
): GatewayConfig => {
  const pushOrigins = env.PUSH_ORIGINS ? (JSON.parse(env.PUSH_ORIGINS) as PushOrigin[]) : undefined;
  const contact = env.GATEWAY_CONTACT;
  const mayRead = parseMayRead(env.MAY_READ);
  const owner = ownerOf(env);
  // What a personal gateway leaves unset, the mode sets; what it sets may contradict the mode.
  const acceptNip9a = flag("ACCEPT_NIP9A", env.ACCEPT_NIP9A, owner !== undefined);
  const watchExternal = flag("WATCH_EXTERNAL", env.WATCH_EXTERNAL, owner !== undefined);
  const externalDm = flag("EXTERNAL_DM", env.EXTERNAL_DM, owner !== undefined);
  // A gateway that relays call, or that reads others, needs none of its own.
  const attachedRelays = list(
    acceptNip9a || watchExternal || owner !== undefined
      ? env.ATTACHED_RELAYS
      : required(env, "ATTACHED_RELAYS"),
  );
  const dm = dmNotifications(env.DM_NOTIFICATIONS, mayRead, attachedRelays.length > 0);
  if (dm === false && watchExternal && externalDm) {
    throw new Error(
      `${owner === undefined ? "EXTERNAL_DM=1" : "MODE=personal"} contradicts DM_NOTIFICATIONS=0`,
    );
  }
  return makeConfig({
    origin: originOf(env),
    apiPath: env.GATEWAY_API_PATH ?? "/v1",
    listenHost: env.LISTEN_HOST ?? "0.0.0.0",
    port: int(env.PORT, 8080),
    name: env.GATEWAY_NAME ?? "Nostr Push Gateway",
    ...(contact ? { contact } : {}),
    secretKey: hexToBytes(required(env, "GATEWAY_SECRET_KEY")),
    vapid: {
      publicKey: required(env, "VAPID_PUBLIC_KEY"),
      privateKey: required(env, "VAPID_PRIVATE_KEY"),
      // Whom a push service can write to. With one person there is one contact.
      subject:
        owner === undefined
          ? required(env, "VAPID_SUBJECT")
          : env.VAPID_SUBJECT || contactLink(env),
    },
    attachedRelays,
    pushOrigins,
    acceptBridges: flag("ACCEPT_BRIDGES", env.ACCEPT_BRIDGES, false),
    zaps: flag("ZAPS", env.ZAPS, owner !== undefined),
    posts: flag("POSTS", env.POSTS, owner !== undefined),
    ...given("maxAuthorsTotal", env.MAX_AUTHORS_TOTAL),
    refusedHosts: list(env.REFUSED_HOSTS),
    maxPendingPerBridge: int(env.MAX_PENDING_PER_BRIDGE, 300),
    ...(owner === undefined ? {} : { owner }),
    ...(env.OWNER_KEY_FILE ? { ownerKeyFile: env.OWNER_KEY_FILE } : {}),
    signerRelays: list(env.SIGNER_RELAYS),
    ...(owner === undefined || env.ACCESS
      ? { access: env.ACCESS === "closed" ? ("closed" as const) : ("open" as const) }
      : {}),
    approvedPubkeys: new Set(list(env.APPROVED_PUBKEYS)),
    limits: {
      ...given("max_subscriptions_per_pubkey", env.MAX_SUBSCRIPTIONS_PER_PUBKEY),
      max_expiry_seconds: int(env.MAX_EXPIRY_SECONDS, 30 * 86400),
      max_payload_bytes: int(env.MAX_PAYLOAD_BYTES, 2400),
      max_body_bytes: int(env.MAX_BODY_BYTES, 524288),
      max_nip9a_relays: int(env.MAX_NIP9A_RELAYS, DEFAULT_LIMITS.max_nip9a_relays),
      ...given("max_read_relays", env.MAX_READ_RELAYS),
    },
    capacity: {
      ...given("maxSubscriptions", env.MAX_SUBSCRIPTIONS_TOTAL),
      ...given("maxPubkeys", env.MAX_PUBKEYS_TOTAL),
    },
    createsPerHour: {
      ...given("perClient", env.MAX_CREATES_PER_CLIENT),
      ...given("perPushOrigin", env.MAX_CREATES_PER_PUSH_ORIGIN),
    },
    guest: { ...given("newRelaysPerHour", env.MAX_NEW_RELAYS_PER_HOUR) },
    ...(env.OPERATOR_CONTACT ? { operatorContact: env.OPERATOR_CONTACT } : {}),
    blockedRelays: list(env.BLOCKED_RELAYS),
    rateLimitPerMinute: int(env.RATE_LIMIT_PER_MINUTE, 600),
    dbPath: env.DB_PATH ?? DEFAULT_DB_PATH,
    mayRead,
    ...(dm !== undefined ? { dm } : {}),
    privilegedPublicKinds: list(env.PRIVILEGED_PUBLIC_KINDS).map((k) => int(k, 0)),
    privateMutes: flag("PRIVATE_MUTES", env.PRIVATE_MUTES, false),
    metricsToken: env.METRICS_TOKEN || null,
    acceptNip9a,
    watchExternal,
    fallbackRelays: list(env.FALLBACK_RELAYS),
    maxExternalRelays: int(env.MAX_EXTERNAL_RELAYS, 200),
    externalDm,
    logSalt: logSalt(env.LOG_SALT),
    logLevel: (env.LOG_LEVEL as GatewayConfig["logLevel"]) ?? "info",
    allowInsecureEndpoints: env.ALLOW_INSECURE_ENDPOINTS === "1",
    allowPrivateRelays: env.ALLOW_PRIVATE_RELAYS === "1",
    relayDialUrls: parseDialUrls(env.RELAY_DIAL_URLS),
    trustProxy: trusted(env.TRUST_PROXY),
    reqPlanning: {
      batchWindowMs: int(env.REQ_BATCH_WINDOW_MS, DEFAULT_REQ_PLANNING.batchWindowMs),
      maxPubkeysPerFilter: int(
        env.REQ_MAX_PUBKEYS_PER_FILTER,
        DEFAULT_REQ_PLANNING.maxPubkeysPerFilter,
      ),
      maxConcurrentLookups: int(
        env.ANON_LOOKUP_CONCURRENCY,
        DEFAULT_REQ_PLANNING.maxConcurrentLookups,
      ),
      nip11: flag("RELAY_NIP11", env.RELAY_NIP11, true),
      limits: parseRelayLimits(env.RELAY_LIMITS),
    },
  });
};
