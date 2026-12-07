/** Bridge configuration from the environment (see `.env.example`). */
import { readFileSync } from "node:fs";
import { getPublicKey, hexToBytes, isLowerHex } from "@nostr-push/protocol";

export interface ApnsCredentials {
  teamId: string;
  keyId: string;
  /** PKCS#8 PEM of the APNs auth key (`.p8`). */
  privateKeyPem: string;
  /** Bundle id, sent as `apns-topic`. */
  topic: string;
}

export interface BridgeConfig {
  /** Public HTTPS origin of the bridge; endpoints and the VAPID `aud` use it. */
  origin: string;
  listenHost: string;
  port: number;
  /** BIP-340 secret key that signs `bridge_proof`. */
  secretKey: Uint8Array;
  /** Extra pubkeys listed in the key document during rotation. */
  previousPubkeys: string[];
  /** Shared secret apps present to obtain handles (stand-in for App Attest or accounts). */
  appAuthToken: string;
  apns: ApnsCredentials | undefined;
  apnsUrls: { production: string; sandbox: string };
  dbPath: string;
  proofTtlSeconds: number;
  /** APNs payload limit (4096 for alert pushes). */
  maxEnvelopeBytes: number;
  /** Largest Web Push body accepted. */
  maxBodyBytes: number;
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
  apns: undefined,
  apnsUrls: DEFAULT_APNS_URLS,
  dbPath: ":memory:",
  proofTtlSeconds: 600,
  maxEnvelopeBytes: 4096,
  maxBodyBytes: 4096,
  logSalt: "",
  logLevel: "info",
  ...over,
});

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
  const keyPath = env.APNS_PRIVATE_KEY_PATH;
  const apns: ApnsCredentials | undefined = keyPath
    ? {
        teamId: req("APNS_TEAM_ID"),
        keyId: req("APNS_KEY_ID"),
        privateKeyPem: readFileSync(keyPath, "utf8"),
        topic: req("APNS_TOPIC"),
      }
    : undefined;
  const proofTtlSeconds = int(env.PROOF_TTL_SECONDS, 600);
  if (proofTtlSeconds < 60 || proofTtlSeconds > 86400) {
    throw new Error("PROOF_TTL_SECONDS must be between 60 and 86400");
  }
  const level = env.LOG_LEVEL ?? "info";
  if (!["debug", "info", "warn", "error"].includes(level)) {
    throw new Error("LOG_LEVEL must be debug, info, warn or error");
  }
  return {
    origin,
    listenHost: env.LISTEN_HOST ?? "0.0.0.0",
    port: int(env.PORT, 8081),
    secretKey,
    previousPubkeys,
    appAuthToken: req("APP_AUTH_TOKEN"),
    apns,
    apnsUrls: {
      production: env.APNS_PRODUCTION_URL || DEFAULT_APNS_URLS.production,
      sandbox: env.APNS_SANDBOX_URL || DEFAULT_APNS_URLS.sandbox,
    },
    dbPath: env.DB_PATH ?? "./bridge.sqlite",
    proofTtlSeconds,
    maxEnvelopeBytes: int(env.MAX_ENVELOPE_BYTES, 4096),
    maxBodyBytes: int(env.MAX_BODY_BYTES, 4096),
    logSalt: env.LOG_SALT ?? "",
    logLevel: level as BridgeConfig["logLevel"],
  };
};
