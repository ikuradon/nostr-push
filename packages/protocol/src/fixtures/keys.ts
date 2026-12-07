/**
 * Throwaway deterministic test keys. Never use them outside tests.
 * secp256k1 secret keys are small integers; their x-only public keys are well known.
 */
import { hexToBytes } from "../encoding.ts";
import { getPublicKey } from "../event.ts";

const sk = (n: number): Uint8Array => hexToBytes(n.toString(16).padStart(64, "0"));

export const TEST_SECRET_KEYS = {
  bridge: sk(1),
  recipient: sk(2),
  alice: sk(3),
  bob: sk(4),
  author: sk(5),
  gateway: sk(6),
  carol: sk(7),
} as const;

export type TestKeyName = keyof typeof TEST_SECRET_KEYS;

export const TEST_PUBKEYS: Record<TestKeyName, string> = Object.fromEntries(
  Object.entries(TEST_SECRET_KEYS).map(([k, v]) => [k, getPublicKey(v)]),
) as Record<TestKeyName, string>;
