/**
 * Private mutes (NIP-WP "Mutes", GUIDE §1): a NIP-44 v2 payload from the user to the gateway
 * `pubkey` holding a JSON array of `kind:10000` tags. Only the ciphertext is stored; it is
 * decrypted at write (to validate it) and lazily at match time into a bounded in-memory cache.
 * Nothing here may reach a log, a metric label, an error message or a response: the parse and
 * decrypt errors are dropped and replaced by fixed codes.
 */
import { decrypt, getConversationKey } from "nostr-tools/nip44";

/**
 * Longest NIP-44 v2 payload (base64 of version, nonce, 2-byte length, 65,536 padded bytes and
 * MAC). Checked before decrypting: nostr-tools also decodes a longer extended format.
 */
export const MAX_PAYLOAD_CHARS = 87472;
/** Shortest NIP-44 v2 payload (NIP-44: 132 characters). */
const MIN_PAYLOAD_CHARS = 132;
const HEX64 = /^[0-9a-f]{64}$/;

/** Why a payload was refused; fixed codes only. */
export type PayloadProblem = "malformed" | "too_many";

/**
 * Decrypts `payload` from `sender` with the gateway key and returns the muted pubkeys (valid
 * `p` tags; other tags are ignored), or the problem. Never throws.
 */
export const readPrivateMutes = (
  secretKey: Uint8Array,
  sender: string,
  payload: string,
  maxEntries: number,
): Set<string> | PayloadProblem => {
  if (payload.length < MIN_PAYLOAD_CHARS || payload.length > MAX_PAYLOAD_CHARS) {
    return "malformed";
  }
  let tags: unknown;
  try {
    tags = JSON.parse(decrypt(payload, getConversationKey(secretKey, sender)));
  } catch {
    // The parser's message can quote the plaintext: it is dropped here.
    return "malformed";
  }
  if (!Array.isArray(tags)) {
    return "malformed";
  }
  const pubkeys = new Set<string>();
  for (const t of tags) {
    if (!Array.isArray(t) || !t.every((v) => typeof v === "string")) {
      return "malformed";
    }
    const [name, value] = t as string[];
    if (name === "p" && value !== undefined && HEX64.test(value)) {
      pubkeys.add(value);
    }
  }
  return pubkeys.size > maxEntries ? "too_many" : pubkeys;
};

/**
 * Decrypted sets per subscription, least recently used first, bounded by the total number of
 * cached pubkeys. An entry is valid only for the exact stored payload it came from, so a change
 * or a clear needs no hook; `forget` drops an entry at once (clear, delete, expiry).
 */
export class PrivateMuteCache {
  readonly #entries = new Map<string, { payload: string; pubkeys: Set<string> }>();
  readonly #secretKey: Uint8Array;
  readonly #maxCached: number;
  readonly #onError: () => void;
  #total = 0;

  /** `onError` is called when a stored payload no longer decrypts (no user data passed). */
  constructor(secretKey: Uint8Array, opts: { maxCached?: number; onError?: () => void } = {}) {
    this.#secretKey = secretKey;
    this.#maxCached = opts.maxCached ?? 100_000;
    this.#onError = opts.onError ?? (() => {});
  }

  /** Whether `pubkey` is in the subscription's stored private mutes (`payload`). */
  has(subId: string, owner: string, payload: string | null, pubkey: string): boolean {
    if (payload === null) {
      this.forget(subId);
      return false;
    }
    let entry = this.#entries.get(subId);
    if (entry?.payload !== payload) {
      this.forget(subId);
      // The entry limit was checked when the payload was accepted.
      const read = readPrivateMutes(this.#secretKey, owner, payload, Number.POSITIVE_INFINITY);
      if (typeof read === "string") {
        // Only after a key change the startup sweep missed, or a tampered database: applied
        // as no private mutes, and remembered, so it is counted once.
        this.#onError();
      }
      entry = { payload, pubkeys: typeof read === "string" ? new Set() : read };
      this.#total += entry.pubkeys.size;
    } else {
      this.#entries.delete(subId); // re-inserted below: most recently used
    }
    this.#entries.set(subId, entry);
    for (const id of this.#entries.keys()) {
      if (this.#total <= this.#maxCached || id === subId) {
        break;
      }
      this.forget(id);
    }
    return entry.pubkeys.has(pubkey);
  }

  forget(subId: string): void {
    const e = this.#entries.get(subId);
    if (e) {
      this.#total -= e.pubkeys.size;
      this.#entries.delete(subId);
    }
  }

  /** Cached subscriptions and pubkeys (tests). */
  get size(): { entries: number; pubkeys: number } {
    return { entries: this.#entries.size, pubkeys: this.#total };
  }
}
