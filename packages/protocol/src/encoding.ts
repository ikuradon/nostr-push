/** Byte and text encodings used on the wire. Pure, no platform dependencies. */

const HEX = "0123456789abcdef";

export const utf8Encode = (s: string): Uint8Array => new TextEncoder().encode(s);
export const utf8Decode = (b: Uint8Array): string => new TextDecoder().decode(b);

/** Lowercase hex. */
export const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (const b of bytes) {
    out += HEX[b >> 4] + (HEX[b & 15] as string);
  }
  return out;
};

/** Accepts lowercase hex only (the NIP's canonical form). */
export const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("invalid lowercase hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

export const isLowerHex = (s: unknown, bytes?: number): s is string =>
  typeof s === "string" &&
  /^[0-9a-f]*$/.test(s) &&
  s.length % 2 === 0 &&
  (bytes === undefined ? s.length > 0 : s.length === bytes * 2);

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const encodeBase64Alphabet = (bytes: Uint8Array, alphabet: string, pad: boolean): string => {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n =
      ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out += alphabet[(n >> 18) & 63] + (alphabet[(n >> 12) & 63] as string);
    out += (alphabet[(n >> 6) & 63] as string) + (alphabet[n & 63] as string);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += (alphabet[(n >> 18) & 63] as string) + (alphabet[(n >> 12) & 63] as string);
    if (pad) {
      out += "==";
    }
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += (alphabet[(n >> 18) & 63] as string) + (alphabet[(n >> 12) & 63] as string);
    out += alphabet[(n >> 6) & 63] as string;
    if (pad) {
      out += "=";
    }
  }
  return out;
};

const decodeBase64Alphabet = (input: string, alphabet: string): Uint8Array => {
  const s = input.replace(/=+$/, "");
  if (s.length % 4 === 1) {
    throw new Error("invalid base64 length");
  }
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (const ch of s) {
    const v = alphabet.indexOf(ch);
    if (v < 0) {
      throw new Error("invalid base64 character");
    }
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 255;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) {
    throw new Error("non-canonical base64 trailing bits");
  }
  return out;
};

const B64URL = `${B64.slice(0, 62)}-_`;

/** Unpadded base64url (the NIP's wire form). */
export const base64urlEncode = (bytes: Uint8Array): string =>
  encodeBase64Alphabet(bytes, B64URL, false);

/**
 * Decodes base64url. Trailing `=` padding is tolerated so that a padded key canonicalises
 * to the same bytes (GUIDE §3 negative fixture); the wire form is unpadded.
 */
export const base64urlDecode = (s: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) {
    throw new Error("invalid base64url");
  }
  return decodeBase64Alphabet(s, B64URL);
};

/** Decode then re-encode unpadded: the canonical form used for comparisons and proofs. */
export const canonicalBase64url = (s: string): string => base64urlEncode(base64urlDecode(s));

/** Standard padded base64 (RFC 4648 §4), as used by NIP-98 headers and bridge envelopes. */
export const base64Encode = (bytes: Uint8Array): string => encodeBase64Alphabet(bytes, B64, true);
export const base64Decode = (s: string): Uint8Array => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
    throw new Error("invalid base64");
  }
  return decodeBase64Alphabet(s, B64);
};

export const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
};

export const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** Cryptographically random bytes from the platform CSPRNG. */
export const randomBytes = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
};

/** Random unpadded base64url string with `bits` bits of entropy (rounded up to bytes). */
export const randomId = (bits = 128): string => base64urlEncode(randomBytes(Math.ceil(bits / 8)));
