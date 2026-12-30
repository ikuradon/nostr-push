/** Bridge configuration from the environment (see `.env.example`). */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { getPublicKey, hexToBytes, isLowerHex, randomId } from "@nostr-push/protocol";
import { type Alert, DEFAULT_ALERT, envelope } from "./envelope.ts";
import type { ApnsEnvironment } from "./store.ts";

/** An APNs auth key (`.p8`). A `KeyObject` does not show the key when it is printed. */
export interface ApnsKey {
  keyId: string;
  key: KeyObject;
}

export interface ApnsCredentials {
  teamId: string;
  /** Bundle id, sent as `apns-topic`. */
  topic: string;
  /** An environment without a key takes no registrations. */
  keys: Partial<Record<ApnsEnvironment, ApnsKey>>;
}

/** Limits for registrations, which anybody can ask for. */
export interface Limits {
  /** Handles and new device tokens asked for from one client address (IPv6: a /64) in an hour. */
  handlesPerAddressHour: number;
  /** Confirmed handles for one device token. */
  handlesPerDevice: number;
  /** Codes to one device token in an hour. Apple advises at most two or three background pushes. */
  codesPerDeviceHour: number;
  /** Codes in a minute, all phones together. */
  codesPerMinute: number;
}

export const DEFAULT_LIMITS: Limits = {
  handlesPerAddressHour: 20,
  handlesPerDevice: 10,
  codesPerDeviceHour: 3,
  codesPerMinute: 60,
};

export interface BridgeConfig {
  /** Public HTTPS origin of the bridge; endpoints and the VAPID `aud` use it. */
  origin: string;
  listenHost: string;
  port: number;
  /** BIP-340 secret key that signs `bridge_proof`. */
  secretKey: Uint8Array;
  /** Extra pubkeys listed in the key document during rotation. */
  previousPubkeys: string[];
  /** If not empty, apps have to present it to obtain handles. It protects nothing by itself. */
  appAuthToken: string;
  limits: Limits;
  /** Take the client address from the last `X-Forwarded-For` hop (behind a proxy). */
  trustProxy: boolean;
  apns: ApnsCredentials | undefined;
  apnsUrls: { production: string; sandbox: string };
  /** What iOS shows when the app's extension does not get to run. */
  alert: Alert;
  dbPath: string;
  proofTtlSeconds: number;
  /** APNs payload limit (4096 for alert pushes). */
  maxEnvelopeBytes: number;
  /** Largest Web Push body accepted. */
  maxBodyBytes: number;
  /** If not empty, `/metrics` needs it as a bearer token. */
  metricsToken: string;
  logSalt: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

export const DEFAULT_APNS_URLS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

const int = (v: string | undefined, d: number): number => {
  const n = v === undefined || v === "" ? d : Number(v);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`invalid integer: ${v}`);
  }
  return n;
};

export const makeConfig = (
  over: Partial<BridgeConfig> & { secretKey: Uint8Array },
): BridgeConfig => ({
  origin: "https://bridge.example.org",
  listenHost: "127.0.0.1",
  port: 0,
  previousPubkeys: [],
  appAuthToken: "",
  limits: DEFAULT_LIMITS,
  trustProxy: false,
  apns: undefined,
  apnsUrls: DEFAULT_APNS_URLS,
  alert: DEFAULT_ALERT,
  dbPath: ":memory:",
  proofTtlSeconds: 600,
  maxEnvelopeBytes: 4096,
  maxBodyBytes: 4096,
  metricsToken: "",
  logSalt: "",
  logLevel: "info",
  ...over,
});

/**
 * Reads a key file, once at the start. A file that every user of the machine can read is
 * refused; one for a group passes, because that is how Kubernetes hands secrets to a process
 * without rights.
 */
const readKey = (setting: string, path: string): KeyObject => {
  const fd = openSync(path, "r");
  let pem: string;
  try {
    if ((fstatSync(fd).mode & 0o007) !== 0) {
      throw new Error(`${setting}: every user of this machine can read the key file (chmod 600)`);
    }
    pem = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Below, without what the parser says about the file.
  }
  if (key?.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error(`${setting}: not an APNs auth key (.p8)`);
  }
  return key;
};

/**
 * Apple's newer keys work for the sandbox or for production, so each has its own settings;
 * `APNS_KEY_ID` and `APNS_PRIVATE_KEY_PATH` are for one key that does both, and fill in for an
 * environment without its own.
 */
const loadApns = (
  env: NodeJS.ProcessEnv,
  req: (k: string) => string,
): ApnsCredentials | undefined => {
  const load = (idSetting: string, pathSetting: string): ApnsKey | undefined =>
    env[idSetting] || env[pathSetting]
      ? { keyId: req(idSetting), key: readKey(pathSetting, req(pathSetting)) }
      : undefined;
  const both = load("APNS_KEY_ID", "APNS_PRIVATE_KEY_PATH");
  const production = load("APNS_PRODUCTION_KEY_ID", "APNS_PRODUCTION_KEY_PATH") ?? both;
  const sandbox = load("APNS_SANDBOX_KEY_ID", "APNS_SANDBOX_KEY_PATH") ?? both;
  if (!production && !sandbox) {
    return undefined;
  }
  return {
    teamId: req("APNS_TEAM_ID"),
    topic: req("APNS_TOPIC"),
    keys: { ...(production ? { production } : {}), ...(sandbox ? { sandbox } : {}) },
  };
};

/** A Web Push body with the 2400 bytes of padded text a gateway should keep to (GUIDE §1.6). */
const USUAL_BODY_BYTES = 2503;

const loadAlert = (env: NodeJS.ProcessEnv, maxEnvelopeBytes: number): Alert => {
  const title = env.ALERT_TITLE || DEFAULT_ALERT.title;
  const body = env.ALERT_BODY || DEFAULT_ALERT.body;
  const alert = {
    title,
    titleKey: env.ALERT_TITLE_KEY || title,
    body,
    bodyKey: env.ALERT_BODY_KEY || body,
  };
  if (Buffer.byteLength(envelope(alert, new Uint8Array(USUAL_BODY_BYTES))) > maxEnvelopeBytes) {
    throw new Error("ALERT_TITLE and ALERT_BODY are too long: pushes would not fit any more");
  }
  return alert;
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): BridgeConfig => {
  const req = (k: string): string => {
    const v = env[k];
    if (!v) {
      throw new Error(`${k} is required`);
    }
    return v;
  };
  const origin = new URL(req("BRIDGE_ORIGIN")).origin;
  const sk = req("BRIDGE_SECRET_KEY");
  if (!isLowerHex(sk, 32)) {
    throw new Error("BRIDGE_SECRET_KEY must be 64 lowercase hex characters");
  }
  const secretKey = hexToBytes(sk);
  getPublicKey(secretKey);
  const previousPubkeys = (env.BRIDGE_PREVIOUS_PUBKEYS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of previousPubkeys) {
    if (!isLowerHex(p, 32)) {
      throw new Error("BRIDGE_PREVIOUS_PUBKEYS must be lowercase hex pubkeys");
    }
  }
  const proofTtlSeconds = int(env.PROOF_TTL_SECONDS, 600);
  if (proofTtlSeconds < 60 || proofTtlSeconds > 86400) {
    throw new Error("PROOF_TTL_SECONDS must be between 60 and 86400");
  }
  const limit = (setting: string, name: keyof Limits): number => {
    const n = int(env[setting], DEFAULT_LIMITS[name]);
    if (n < 1) {
      throw new Error(`${setting} must be at least 1`);
    }
    return n;
  };
  const metricsToken = env.METRICS_TOKEN ?? "";
  if (metricsToken !== "" && metricsToken.length < 16) {
    throw new Error("METRICS_TOKEN must be at least 16 characters");
  }
  const level = env.LOG_LEVEL ?? "info";
  if (!["debug", "info", "warn", "error"].includes(level)) {
    throw new Error("LOG_LEVEL must be debug, info, warn or error");
  }
  const maxEnvelopeBytes = int(env.MAX_ENVELOPE_BYTES, 4096);
  return {
    origin,
    listenHost: env.LISTEN_HOST ?? "0.0.0.0",
    port: int(env.PORT, 8081),
    secretKey,
    previousPubkeys,
    appAuthToken: env.APP_AUTH_TOKEN ?? "",
    limits: {
      handlesPerAddressHour: limit("LIMIT_HANDLES_PER_ADDRESS_HOUR", "handlesPerAddressHour"),
      handlesPerDevice: limit("LIMIT_HANDLES_PER_DEVICE", "handlesPerDevice"),
      codesPerDeviceHour: limit("LIMIT_CODES_PER_DEVICE_HOUR", "codesPerDeviceHour"),
      codesPerMinute: limit("LIMIT_CODES_PER_MINUTE", "codesPerMinute"),
    },
    trustProxy: env.TRUST_PROXY === "1",
    apns: loadApns(env, req),
    apnsUrls: {
      production: env.APNS_PRODUCTION_URL || DEFAULT_APNS_URLS.production,
      sandbox: env.APNS_SANDBOX_URL || DEFAULT_APNS_URLS.sandbox,
    },
    alert: loadAlert(env, maxEnvelopeBytes),
    dbPath: env.DB_PATH ?? "./bridge.sqlite",
    proofTtlSeconds,
    maxEnvelopeBytes,
    maxBodyBytes: int(env.MAX_BODY_BYTES, 4096),
    metricsToken,
    // Without a salt anybody with a list of handles could find them in the log.
    logSalt: env.LOG_SALT || randomId(128),
    logLevel: level as BridgeConfig["logLevel"],
  };
};
