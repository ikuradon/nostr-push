import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes, isLowerHex } from "./encoding.ts";
import { sha256 } from "./hash.ts";

/** A signed NIP-01 event. */
export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/** An unsigned event as passed to a NIP-07 `signEvent`. */
export interface EventTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface UnsignedEvent extends EventTemplate {
  pubkey: string;
}

/** NIP-01 commitment serialisation (`JSON.stringify` applies the NIP-01 escapes). */
export const serializeEvent = (e: UnsignedEvent): string =>
  JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);

export const getEventHash = (e: UnsignedEvent): string => bytesToHex(sha256(serializeEvent(e)));

/** Structural check of a NIP-01 event object (no signature check). */
export const isEventShape = (e: unknown): e is NostrEvent => {
  if (typeof e !== "object" || e === null) {
    return false;
  }
  const v = e as Record<string, unknown>;
  return (
    isLowerHex(v.id, 32) &&
    isLowerHex(v.pubkey, 32) &&
    isLowerHex(v.sig, 64) &&
    Number.isSafeInteger(v.created_at) &&
    (v.created_at as number) >= 0 &&
    Number.isSafeInteger(v.kind) &&
    (v.kind as number) >= 0 &&
    (v.kind as number) <= 65535 &&
    typeof v.content === "string" &&
    Array.isArray(v.tags) &&
    v.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))
  );
};

/** Verifies shape, id hash and BIP-340 signature. Never throws. */
export const verifyEvent = (e: unknown): e is NostrEvent => {
  if (!isEventShape(e)) {
    return false;
  }
  try {
    if (getEventHash(e) !== e.id) {
      return false;
    }
    return schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
  } catch {
    return false;
  }
};

export const getPublicKey = (secretKey: Uint8Array): string =>
  bytesToHex(schnorr.getPublicKey(secretKey));

/** Signs a template with a raw secret key (used by the gateway and in tests). */
export const finalizeEvent = (t: EventTemplate, secretKey: Uint8Array): NostrEvent => {
  const pubkey = getPublicKey(secretKey);
  const unsigned: UnsignedEvent = {
    kind: t.kind,
    created_at: t.created_at,
    tags: t.tags,
    content: t.content,
    pubkey,
  };
  const id = getEventHash(unsigned);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secretKey));
  return { ...unsigned, id, sig };
};

export const generateSecretKey = (): Uint8Array => schnorr.utils.randomSecretKey();

/** Values of all tags with the given name (first element after the name). */
export const tagValues = (e: { tags: string[][] }, name: string): string[] =>
  e.tags.filter((t) => t[0] === name && typeof t[1] === "string").map((t) => t[1] as string);

export const firstTag = (e: { tags: string[][] }, name: string): string[] | undefined =>
  e.tags.find((t) => t[0] === name);

/** NIP-70 protected event marker. */
export const isProtected = (e: { tags: string[][] }): boolean => e.tags.some((t) => t[0] === "-");

/** When the event expires (NIP-40), or `undefined`: a value that is no Unix time never does. */
export const expirationOf = (e: { tags: string[][] }): number | undefined => {
  const at = firstTag(e, "expiration")?.[1];
  return at !== undefined && /^\d+$/.test(at) ? Number(at) : undefined;
};

export const unixNow = (): number => Math.floor(Date.now() / 1000);
