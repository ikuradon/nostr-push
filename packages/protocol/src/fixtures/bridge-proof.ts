/** GUIDE §3 bridge_proof test vectors and negative fixtures. */
import type { BridgeProofInput } from "../bridge-proof.ts";
import type { BridgeProof } from "../types.ts";

export const BRIDGE_PROOF_VECTOR = {
  bridgeSecretKey: "0000000000000000000000000000000000000000000000000000000000000001",
  bridgePubkey: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  recipient: "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
  endpoint: "https://bridge.example.org/v1/apns/production/h-test-0001",
  /** P-256 generator G, uncompressed, unpadded base64url. */
  vapidPublicKey:
    "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU",
  /** P-256 point 2G. */
  p256dh: "BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E",
  expiresAt: 1764806400,
  serialized:
    '["nostr-push-bridge-proof",1,"https://bridge.example.org/v1/apns/production/h-test-0001","BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU","c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5","BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E",1764806400]',
  sha256: "958fbba0bde09d8755925409405792409b2a3dfe1d777c5f87d27259a5de1bbc",
  /** BIP-340 signature with all-zero auxiliary randomness, as published in GUIDE §3. */
  sig: "61766090dcee83df35e41e306ce937f7421bcf6bc7e34e096118adf0d6aa49793847a087d0b01ae0a950ec037c07c65ea8d8b62cec8c46cd5c8a9f9b6201912d",
} as const;

/** The same for version 2: the rest is as in `BRIDGE_PROOF_VECTOR`. */
export const BLINDED_PROOF_VECTOR = {
  blind: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  /** What the app gives the bridge. */
  recipientHash: "5c6408b063aa317ff0b4a7823d8f49d5b2c83e2a5c9d7518cb744fbac37fe9a8",
  serialized:
    '["nostr-push-bridge-proof",2,"https://bridge.example.org/v1/apns/production/h-test-0001","BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU","5c6408b063aa317ff0b4a7823d8f49d5b2c83e2a5c9d7518cb744fbac37fe9a8","BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E",1764806400]',
  sha256: "79296736ca40c9ce3d377fb45542f7ca8024bd8e7952ae40cf6caa4b936bdd4f",
  sig: "332f646dabe0ccb4a2a68314e98357f15046d1c70afb3382e2f7448e7bb09194f304bdea54f2941ea00aa2791f1eff0f54bb980ec61eb054130f21824f83b159",
} as const;

export const bridgeProofVectorInput: BridgeProofInput = {
  endpoint: BRIDGE_PROOF_VECTOR.endpoint,
  vapidPublicKey: BRIDGE_PROOF_VECTOR.vapidPublicKey,
  recipient: BRIDGE_PROOF_VECTOR.recipient,
  p256dh: BRIDGE_PROOF_VECTOR.p256dh,
  expiresAt: BRIDGE_PROOF_VECTOR.expiresAt,
};

export const bridgeProofVectorProof: BridgeProof = {
  pubkey: BRIDGE_PROOF_VECTOR.bridgePubkey,
  expires_at: BRIDGE_PROOF_VECTOR.expiresAt,
  sig: BRIDGE_PROOF_VECTOR.sig,
};

export const blindedProofVectorInput: BridgeProofInput = {
  ...bridgeProofVectorInput,
  version: 2,
  recipient: BLINDED_PROOF_VECTOR.recipientHash,
};

export const blindedProofVectorProof: BridgeProof = {
  ...bridgeProofVectorProof,
  sig: BLINDED_PROOF_VECTOR.sig,
  blind: BLINDED_PROOF_VECTOR.blind,
};

/** A time at which the vectors' proofs are still valid. */
export const BRIDGE_PROOF_VALID_AT = BRIDGE_PROOF_VECTOR.expiresAt - 3600;

export interface BridgeProofNegative {
  name: string;
  proof: BridgeProof;
  request: Omit<BridgeProofInput, "expiresAt" | "version">;
  now: number;
  /** Expected outcome: the GUIDE says a padded key must still verify. */
  valid: boolean;
}

const req = {
  endpoint: BRIDGE_PROOF_VECTOR.endpoint,
  vapidPublicKey: BRIDGE_PROOF_VECTOR.vapidPublicKey,
  recipient: BRIDGE_PROOF_VECTOR.recipient,
  p256dh: BRIDGE_PROOF_VECTOR.p256dh,
};

export const BRIDGE_PROOF_NEGATIVES: BridgeProofNegative[] = [
  {
    name: "uppercase hex signature",
    proof: { ...bridgeProofVectorProof, sig: BRIDGE_PROOF_VECTOR.sig.toUpperCase() },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "uppercase hex pubkey",
    proof: { ...bridgeProofVectorProof, pubkey: BRIDGE_PROOF_VECTOR.bridgePubkey.toUpperCase() },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "padded base64url p256dh canonicalises and verifies",
    proof: bridgeProofVectorProof,
    request: { ...req, p256dh: `${req.p256dh}=` },
    now: BRIDGE_PROOF_VALID_AT,
    valid: true,
  },
  {
    name: "padded base64url vapid key canonicalises and verifies",
    proof: bridgeProofVectorProof,
    request: { ...req, vapidPublicKey: `${req.vapidPublicKey}=` },
    now: BRIDGE_PROOF_VALID_AT,
    valid: true,
  },
  {
    name: "one flipped byte in endpoint",
    proof: bridgeProofVectorProof,
    request: { ...req, endpoint: req.endpoint.replace("h-test-0001", "h-test-0002") },
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "expires_at in the past",
    proof: bridgeProofVectorProof,
    request: req,
    now: BRIDGE_PROOF_VECTOR.expiresAt + 1,
    valid: false,
  },
  {
    name: "version 2 with another blind",
    proof: { ...blindedProofVectorProof, blind: "11".repeat(32) },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "version 2 without its blind",
    proof: { ...bridgeProofVectorProof, sig: BLINDED_PROOF_VECTOR.sig },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "version 2 with uppercase hex in blind",
    proof: { ...blindedProofVectorProof, blind: BLINDED_PROOF_VECTOR.blind.toUpperCase() },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
  {
    name: "version 1 with a blind",
    proof: { ...bridgeProofVectorProof, blind: BLINDED_PROOF_VECTOR.blind },
    request: req,
    now: BRIDGE_PROOF_VALID_AT,
    valid: false,
  },
];
