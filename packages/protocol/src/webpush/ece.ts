/**
 * RFC 8291 Web Push message encryption with RFC 8188 `aes128gcm`, single record.
 * Uses WebCrypto only (Node 20+, browsers, workers).
 */
import {
  base64urlDecode,
  base64urlEncode,
  concatBytes,
  randomBytes,
  utf8Encode,
} from "../encoding.ts";

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;

/** `aes128gcm` overhead for one record: 86-byte header (keyid = 65 bytes) + 16-byte tag + 1 delimiter. */
export const AES128GCM_OVERHEAD = 103;
export const DEFAULT_RECORD_SIZE = 4096;

const buf = (b: Uint8Array): ArrayBuffer =>
  b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

const hkdf = async (
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  bytes: number,
): Promise<Uint8Array> => {
  const key = await subtle().importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(info) },
    key,
    bytes * 8,
  );
  return new Uint8Array(bits);
};

const importP256Public = (raw: Uint8Array): Promise<CryptoKey> =>
  subtle().importKey("raw", buf(raw), { name: "ECDH", namedCurve: "P-256" }, true, []);

/** Imports a raw 32-byte P-256 private scalar together with its 65-byte public point. */
export const importP256Private = (
  d: Uint8Array,
  publicKey: Uint8Array,
  usage: "ECDH" | "ECDSA",
): Promise<CryptoKey> => {
  if (publicKey.length !== 65 || publicKey[0] !== 4 || d.length !== 32) {
    throw new Error("invalid P-256 key");
  }
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: base64urlEncode(d),
    x: base64urlEncode(publicKey.slice(1, 33)),
    y: base64urlEncode(publicKey.slice(33, 65)),
    ext: true,
  };
  return subtle().importKey(
    "jwk",
    jwk,
    usage === "ECDH"
      ? { name: "ECDH", namedCurve: "P-256" }
      : { name: "ECDSA", namedCurve: "P-256" },
    true,
    usage === "ECDH" ? ["deriveBits"] : ["sign"],
  );
};

export interface P256KeyPair {
  /** 65-byte uncompressed point. */
  publicKey: Uint8Array;
  /** 32-byte scalar. */
  privateKey: Uint8Array;
}

export const generateP256KeyPair = async (): Promise<P256KeyPair> => {
  const kp = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const jwk = await subtle().exportKey("jwk", kp.privateKey);
  const pub = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
  return { publicKey: pub, privateKey: base64urlDecode(jwk.d as string) };
};

const ecdh = async (priv: CryptoKey, pub: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(
    await subtle().deriveBits({ name: "ECDH", public: await importP256Public(pub) }, priv, 256),
  );

const deriveKeys = async (
  ecdhSecret: Uint8Array,
  authSecret: Uint8Array,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
  salt: Uint8Array,
): Promise<{ cek: CryptoKey; nonce: Uint8Array }> => {
  const keyInfo = concatBytes(utf8Encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cekBytes = await hkdf(salt, ikm, utf8Encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8Encode("Content-Encoding: nonce\0"), 12);
  const cek = await subtle().importKey("raw", buf(cekBytes), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return { cek, nonce };
};

export interface EncryptOptions {
  /** Total plaintext length including the 0x02 delimiter and zero padding. */
  paddedLength?: number;
  recordSize?: number;
  /** Fixed values for test vectors only. */
  salt?: Uint8Array;
  asKeyPair?: P256KeyPair;
}

/** Encrypts `plaintext` for a subscription (`p256dh`, `auth` as raw bytes). */
export const encryptAes128gcm = async (
  plaintext: Uint8Array,
  uaPublic: Uint8Array,
  authSecret: Uint8Array,
  opts: EncryptOptions = {},
): Promise<Uint8Array> => {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) {
    throw new Error("invalid p256dh");
  }
  if (authSecret.length !== 16) {
    throw new Error("invalid auth secret");
  }
  const rs = opts.recordSize ?? DEFAULT_RECORD_SIZE;
  const padded = Math.max(opts.paddedLength ?? plaintext.length + 1, plaintext.length + 1);
  // RFC 8291 §4: rs MUST be greater than the record (plaintext + delimiter + padding + tag).
  if (padded + 16 >= rs) {
    throw new Error("plaintext exceeds one record");
  }
  const salt = opts.salt ?? randomBytes(16);
  const as = opts.asKeyPair ?? (await generateP256KeyPair());
  const asPriv = await importP256Private(as.privateKey, as.publicKey, "ECDH");
  const secret = await ecdh(asPriv, uaPublic);
  const { cek, nonce } = await deriveKeys(secret, authSecret, uaPublic, as.publicKey, salt);
  const record = new Uint8Array(padded);
  record.set(plaintext);
  record[plaintext.length] = 2;
  const ct = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv: buf(nonce) }, cek, buf(record)),
  );
  const header = new Uint8Array(16 + 4 + 1 + as.publicKey.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs);
  header[20] = as.publicKey.length;
  header.set(as.publicKey, 21);
  return concatBytes(header, ct);
};

/** Decrypts an `aes128gcm` body with the subscription's private key (tests, bridges' apps). */
export const decryptAes128gcm = async (
  body: Uint8Array,
  ua: P256KeyPair,
  authSecret: Uint8Array,
): Promise<Uint8Array> => {
  if (body.length < 21) {
    throw new Error("body too short");
  }
  const salt = body.slice(0, 16);
  const idlen = body[20] as number;
  const asPublic = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  const uaPriv = await importP256Private(ua.privateKey, ua.publicKey, "ECDH");
  const secret = await ecdh(uaPriv, asPublic);
  const { cek, nonce } = await deriveKeys(secret, authSecret, ua.publicKey, asPublic, salt);
  const record = new Uint8Array(
    await subtle().decrypt({ name: "AES-GCM", iv: buf(nonce) }, cek, buf(ct)),
  );
  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) {
    end--;
  }
  if (end < 0 || record[end] !== 2) {
    throw new Error("missing last-record delimiter");
  }
  return record.slice(0, end);
};

/**
 * Padded plaintext length for a payload: rounded up to a multiple of `step` bytes
 * (GUIDE §1.6), never above `budget`. Returns `undefined` if the payload does not fit.
 */
export const paddedLength = (
  plaintextLength: number,
  budget: number,
  step = 256,
): number | undefined => {
  const min = plaintextLength + 1;
  if (min > budget) {
    return undefined;
  }
  return Math.min(Math.ceil(min / step) * step, budget);
};
