import { describe, expect, it } from "vitest";
import {
  BLINDED_PROOF_VECTOR,
  BRIDGE_PROOF_NEGATIVES,
  BRIDGE_PROOF_VALID_AT,
  BRIDGE_PROOF_VECTOR,
  blindedProofVectorInput,
  blindedProofVectorProof,
  bridgeProofVectorInput,
  bridgeProofVectorProof,
} from "../src/fixtures/index.ts";
import {
  blindedRecipient,
  bridgeProofHash,
  bytesToHex,
  hexToBytes,
  serializeBridgeProof,
  signBridgeProof,
  verifyBridgeProof,
} from "../src/index.ts";

describe("bridge_proof GUIDE §3 vector", () => {
  it("serialises canonically", () => {
    expect(serializeBridgeProof(bridgeProofVectorInput)).toBe(BRIDGE_PROOF_VECTOR.serialized);
  });

  it("hashes to the published SHA-256", () => {
    expect(bytesToHex(bridgeProofHash(bridgeProofVectorInput))).toBe(BRIDGE_PROOF_VECTOR.sha256);
  });

  it("reproduces the published signature with @noble/curves (aux randomness all zero)", () => {
    const proof = signBridgeProof(
      bridgeProofVectorInput,
      hexToBytes(BRIDGE_PROOF_VECTOR.bridgeSecretKey),
      new Uint8Array(32),
    );
    expect(proof.pubkey).toBe(BRIDGE_PROOF_VECTOR.bridgePubkey);
    expect(proof.sig).toBe(BRIDGE_PROOF_VECTOR.sig);
  });

  it("verifies the published proof", () => {
    expect(
      verifyBridgeProof(bridgeProofVectorProof, bridgeProofVectorInput, {
        listedPubkeys: [BRIDGE_PROOF_VECTOR.bridgePubkey],
        now: BRIDGE_PROOF_VALID_AT,
      }),
    ).toEqual({ ok: true });
  });

  it("rejects an unlisted bridge key", () => {
    expect(
      verifyBridgeProof(bridgeProofVectorProof, bridgeProofVectorInput, {
        listedPubkeys: ["0".repeat(64)],
        now: BRIDGE_PROOF_VALID_AT,
      }),
    ).toEqual({ ok: false, reason: "unlisted" });
  });

  it("rejects a different recipient", () => {
    const r = verifyBridgeProof(
      bridgeProofVectorProof,
      { ...bridgeProofVectorInput, recipient: BRIDGE_PROOF_VECTOR.bridgePubkey },
      { now: BRIDGE_PROOF_VALID_AT },
    );
    expect(r.ok).toBe(false);
  });

  it("version 2: the hash, the array and the signature are the published ones", () => {
    const { blind, recipientHash, serialized, sha256, sig } = BLINDED_PROOF_VECTOR;
    const { recipient, bridgeSecretKey, bridgePubkey } = BRIDGE_PROOF_VECTOR;
    expect(blindedRecipient(blind, recipient)).toBe(recipientHash);
    expect(serializeBridgeProof(blindedProofVectorInput)).toBe(serialized);
    expect(bytesToHex(bridgeProofHash(blindedProofVectorInput))).toBe(sha256);
    const key = hexToBytes(bridgeSecretKey);
    expect(signBridgeProof(blindedProofVectorInput, key, new Uint8Array(32)).sig).toBe(sig);
    const opts = { listedPubkeys: [bridgePubkey], now: BRIDGE_PROOF_VALID_AT };
    expect(verifyBridgeProof(blindedProofVectorProof, bridgeProofVectorInput, opts)).toEqual({
      ok: true,
    });
    const somebodyElse = { ...bridgeProofVectorInput, recipient: bridgePubkey };
    expect(verifyBridgeProof(blindedProofVectorProof, somebodyElse, opts).ok).toBe(false);
  });

  for (const n of BRIDGE_PROOF_NEGATIVES) {
    it(`negative fixture: ${n.name}`, () => {
      const r = verifyBridgeProof(n.proof, n.request, { now: n.now });
      expect(r.ok).toBe(n.valid);
    });
  }
});
