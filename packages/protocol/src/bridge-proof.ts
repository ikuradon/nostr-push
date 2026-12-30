/**
 * `bridge_proof` (NIP-WP "Bridges"): a BIP-340 signature over the SHA-256 of the UTF-8 JSON
 * array `["nostr-push-bridge-proof",1,endpoint,vapid_public_key,recipient,p256dh,expires_at]`
 * serialised like a NIP-01 commitment. Version 2 has a hash in place of the recipient
 * (`blindedRecipient`), so that the bridge signs without learning who it is for.
 */
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, canonicalBase64url, hexToBytes, isLowerHex } from "./encoding.ts";
import { unixNow } from "./event.ts";
import { sha256, sha256Hex } from "./hash.ts";
import type { BridgeProof } from "./types.ts";

export const BRIDGE_PROOF_TAG = "nostr-push-bridge-proof";
export const BRIDGE_PROOF_VERSION = 1;
export const BLINDED_PROOF_VERSION = 2;
/** Bridges SHOULD set `expires_at` at most 24 h after issuance. */
export const BRIDGE_PROOF_MAX_LIFETIME_SECONDS = 86400;

export interface BridgeProofInput {
  endpoint: string;
  vapidPublicKey: string;
  /** The pubkey of whom the pushes are for; in version 2 its hash (`blindedRecipient`). */
  recipient: string;
  p256dh: string;
  expiresAt: number;
  /** Default 1. */
  version?: 1 | 2;
}

/**
 * What a bridge is given in version 2 in place of the recipient's pubkey: the SHA-256 of `blind`
 * (32 random bytes, new for each proof) and the pubkey. All three are lowercase hex.
 */
export const blindedRecipient = (blind: string, recipient: string): string => {
  if (!isLowerHex(blind, 32) || !isLowerHex(recipient, 32)) {
    throw new Error("blind and recipient must be 32 bytes of lowercase hex");
  }
  return sha256Hex(hexToBytes(blind + recipient));
};

/** The canonical serialised array (throws on non-canonicalisable input). */
export const serializeBridgeProof = (i: BridgeProofInput): string => {
  if (!isLowerHex(i.recipient, 32)) {
    throw new Error("recipient must be lowercase hex");
  }
  if (!Number.isSafeInteger(i.expiresAt)) {
    throw new Error("expires_at must be an integer");
  }
  return JSON.stringify([
    BRIDGE_PROOF_TAG,
    i.version ?? BRIDGE_PROOF_VERSION,
    i.endpoint,
    canonicalBase64url(i.vapidPublicKey),
    i.recipient,
    canonicalBase64url(i.p256dh),
    i.expiresAt,
  ]);
};

export const bridgeProofHash = (i: BridgeProofInput): Uint8Array => sha256(serializeBridgeProof(i));

/**
 * Signs a proof; `auxRand` defaults to fresh randomness (tests pass 32 zero bytes). `blind` is not
 * in it: the bridge does not know it, and the app adds it for the gateway.
 */
export const signBridgeProof = (
  i: BridgeProofInput,
  secretKey: Uint8Array,
  auxRand?: Uint8Array,
): BridgeProof => ({
  pubkey: bytesToHex(schnorr.getPublicKey(secretKey)),
  expires_at: i.expiresAt,
  sig: bytesToHex(schnorr.sign(bridgeProofHash(i), secretKey, auxRand)),
});

export type BridgeProofFailure = "malformed" | "unlisted" | "expired" | "signature";

/**
 * Verifies a proof against the request values. `listedPubkeys` comes from the bridge key
 * document. A proof with `blind` is a version 2. Uppercase hex is rejected (canonical form is
 * lowercase).
 */
export const verifyBridgeProof = (
  proof: BridgeProof,
  req: Omit<BridgeProofInput, "expiresAt" | "version">,
  opts: { listedPubkeys?: readonly string[]; now?: number } = {},
): { ok: true } | { ok: false; reason: BridgeProofFailure } => {
  const { blind } = proof;
  if (
    !isLowerHex(proof.pubkey, 32) ||
    !isLowerHex(proof.sig, 64) ||
    (blind !== undefined && !isLowerHex(blind, 32)) ||
    !Number.isSafeInteger(proof.expires_at)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (opts.listedPubkeys && !opts.listedPubkeys.includes(proof.pubkey)) {
    return { ok: false, reason: "unlisted" };
  }
  if (proof.expires_at <= (opts.now ?? unixNow())) {
    return { ok: false, reason: "expired" };
  }
  try {
    const msg = bridgeProofHash({
      ...req,
      expiresAt: proof.expires_at,
      ...(blind === undefined
        ? { version: BRIDGE_PROOF_VERSION }
        : { version: BLINDED_PROOF_VERSION, recipient: blindedRecipient(blind, req.recipient) }),
    });
    return schnorr.verify(hexToBytes(proof.sig), msg, hexToBytes(proof.pubkey))
      ? { ok: true }
      : { ok: false, reason: "signature" };
  } catch {
    return { ok: false, reason: "malformed" };
  }
};
