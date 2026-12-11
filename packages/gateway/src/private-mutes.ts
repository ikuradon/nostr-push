/**
 * Private mutes (NIP-WP "Mutes", GUIDE §1): a NIP-44 v2 payload from the user to the gateway
 * `pubkey` holding a JSON array of `kind:10000` tags. Only the ciphertext is stored; it is
 * decrypted at write (to validate it) and lazily at match time into a bounded in-memory cache.
 * Nothing here may reach a log, a metric label, an error message or a response: the parse and
 * decrypt errors are dropped and replaced by fixed codes.
 */
import { createHash } from "node:crypto";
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

/** The cache's weight of a set: one per entry and one per pubkey. */
const weight = (pubkeys: Set<string>): number => 1 + pubkeys.size;

const digest = (payload: string): string => createHash("sha256").update(payload).digest("hex");

/**
 * Decrypted sets per subscription, least recently used first, bounded by their weight (one per
 * entry plus one per pubkey). An entry is valid only for the exact stored payload it came from
 * (kept as a SHA-256, not the payload), so a change or a clear needs no hook; `forget` and
 * `retain` drop entries at once (clear, delete, expiry, an operator purge).
 */
export class PrivateMuteCache {
  readonly #entries = new Map<string, { digest: string; pubkeys: Set<string> }>();
  readonly #secretKey: Uint8Array;
  readonly #maxCached: number;
  readonly #onError: () => void;
  #total = 0;

  /**
   * `maxCached`: the weight bound (default 100,000, a few MB). `onError` is called when a
   * stored payload no longer decrypts (no user data passed).
   */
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
    const d = digest(payload);
    if (entry?.digest !== d) {
      this.forget(subId);
      // The entry limit was checked when the payload was accepted.
      const read = readPrivateMutes(this.#secretKey, owner, payload, Number.POSITIVE_INFINITY);
      if (typeof read === "string") {
        // Only after a key change the startup sweep missed, or a tampered database: applied
        // as no private mutes, and remembered, so it is counted once.
        this.#onError();
      }
      entry = { digest: d, pubkeys: typeof read === "string" ? new Set() : read };
      this.#total += weight(entry.pubkeys);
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
      this.#total -= weight(e.pubkeys);
      this.#entries.delete(subId);
    }
  }

  /** Drops every entry whose subscription is not in `stored` (those still holding a payload). */
  retain(stored: Set<string>): void {
    for (const id of [...this.#entries.keys()]) {
      if (!stored.has(id)) {
        this.forget(id);
      }
    }
  }

  /** Cached subscriptions and their weight (tests). */
  get size(): { entries: number; weight: number } {
    return { entries: this.#entries.size, weight: this.#total };
  }
}
