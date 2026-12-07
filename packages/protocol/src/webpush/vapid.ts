/** RFC 8292 VAPID: ES256 JWT signing and verification with WebCrypto. */
import {
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  utf8Decode,
  utf8Encode,
} from "../encoding.ts";
import { importP256Private } from "./ece.ts";

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (b: Uint8Array): ArrayBuffer =>
  b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export interface VapidKeys {
  /** Unpadded base64url 65-byte uncompressed point (the `applicationServerKey`). */
  publicKey: string;
  /** Unpadded base64url 32-byte scalar. */
  privateKey: string;
}

export const generateVapidKeys = async (): Promise<VapidKeys> => {
  const kp = (await subtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = await subtle().exportKey("jwk", kp.privateKey);
  const pub = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
  return { publicKey: base64urlEncode(pub), privateKey: jwk.d as string };
};

/** Maximum JWT lifetime accepted (RFC 8292 §2: no more than 24 hours). */
export const VAPID_MAX_LIFETIME_SECONDS = 86400;

export interface VapidClaims {
  /** A string, or (as received) an array of strings containing the push origin. */
  aud: string | string[];
  exp: number;
  sub: string;
  nbf?: number;
}

/** Builds `Authorization: vapid t=<jwt>, k=<key>` for an endpoint. */
export const vapidAuthorization = async (
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  opts: { now?: number; lifetimeSeconds?: number } = {},
): Promise<string> => {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const claims: VapidClaims = {
    aud: new URL(endpoint).origin,
    exp: now + (opts.lifetimeSeconds ?? 12 * 3600),
    sub: subject,
  };
  const header = base64urlEncode(utf8Encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = base64urlEncode(utf8Encode(JSON.stringify(claims)));
  const signingInput = `${header}.${body}`;
  const key = await importP256Private(
    base64urlDecode(keys.privateKey),
    base64urlDecode(keys.publicKey),
    "ECDSA",
  );
  const sig = new Uint8Array(
    await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, key, buf(utf8Encode(signingInput))),
  );
  return `vapid t=${signingInput}.${base64urlEncode(sig)}, k=${keys.publicKey}`;
};

export const parseVapidAuthorization = (
  header: string | null | undefined,
): { token: string; key: string } | undefined => {
  if (!header) {
    return undefined;
  }
  const m = /^vapid\s+(.*)$/i.exec(header.trim());
  if (!m) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (const part of (m[1] as string).split(",")) {
    const i = part.indexOf("=");
    if (i > 0) {
      params[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
    }
  }
  return params.t && params.k ? { token: params.t, key: params.k } : undefined;
};

export type VapidFailure = "missing" | "malformed" | "key" | "signature" | "audience" | "expired";

/**
 * Verifies a VAPID `Authorization` header. `expectedKey` (if given) is the key the
 * subscription or handle is bound to; a different `k` fails with `key`.
 */
export const verifyVapidAuthorization = async (
  header: string | null | undefined,
  opts: { audience: string; expectedKey?: string; now?: number },
): Promise<
  { ok: true; key: string; claims: VapidClaims } | { ok: false; reason: VapidFailure }
> => {
  const parsed = parseVapidAuthorization(header);
  if (!parsed) {
    return { ok: false, reason: header ? "malformed" : "missing" };
  }
  let keyBytes: Uint8Array;
  try {
    keyBytes = base64urlDecode(parsed.key);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (keyBytes.length !== 65 || keyBytes[0] !== 4) {
    return { ok: false, reason: "malformed" };
  }
  if (opts.expectedKey !== undefined) {
    let expected: Uint8Array | undefined;
    try {
      expected = base64urlDecode(opts.expectedKey);
    } catch {
      expected = undefined;
    }
    if (!expected || !bytesEqual(keyBytes, expected)) {
      return { ok: false, reason: "key" };
    }
  }
  const parts = parsed.token.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed" };
  }
  let raw: unknown;
  let sig: Uint8Array;
  try {
    const header = JSON.parse(utf8Decode(base64urlDecode(parts[0] as string))) as unknown;
    if (
      typeof header !== "object" ||
      header === null ||
      (header as { alg?: unknown }).alg !== "ES256"
    ) {
      return { ok: false, reason: "malformed" };
    }
    raw = JSON.parse(utf8Decode(base64urlDecode(parts[1] as string)));
    sig = base64urlDecode(parts[2] as string);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "malformed" };
  }
  const claims = raw as Record<string, unknown>;
  let valid = false;
  try {
    const pub = await subtle().importKey(
      "raw",
      buf(keyBytes),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    valid = await subtle().verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      buf(sig),
      buf(utf8Encode(`${parts[0]}.${parts[1]}`)),
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    return { ok: false, reason: "signature" };
  }
  // RFC 7519 §4.1.3: `aud` is a string or an array of strings.
  const aud = claims.aud;
  const audOk =
    aud === opts.audience ||
    (Array.isArray(aud) &&
      aud.every((a) => typeof a === "string") &&
      (aud as string[]).includes(opts.audience));
  if (!audOk) {
    return { ok: false, reason: "audience" };
  }
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (
    typeof claims.exp !== "number" ||
    claims.exp <= now ||
    claims.exp > now + VAPID_MAX_LIFETIME_SECONDS
  ) {
    return { ok: false, reason: "expired" };
  }
  // RFC 7519 §4.1.5: not before.
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > now)) {
    return { ok: false, reason: "expired" };
  }
  if (claims.sub !== undefined && typeof claims.sub !== "string") {
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, key: parsed.key, claims: claims as unknown as VapidClaims };
};
