/**
 * The secret addresses that relays call (NIP-9A, GUIDE §1.5): one for each subscription and
 * relay, `<origin><api path>/9a/<secret>`. Whoever knows one can post in the relay's name, so it
 * stands in Settings and nowhere else: not in a log, an error, a metric or the database.
 */
import { createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { base64urlEncode, normalizeRelayUrl } from "@nostr-push/protocol";
import type { CallbackRow, Store, SubscriptionRow } from "./db.ts";

const hashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

export class Callbacks {
  readonly #store: Store;
  readonly #key: Uint8Array;
  readonly #base: string;

  /** `base`: the address up to the secret. */
  constructor(store: Store, secretKey: Uint8Array, base: string) {
    this.#store = store;
    this.#key = new Uint8Array(hkdfSync("sha256", secretKey, "", "nostr-push nip9a callbacks", 32));
    this.#base = base;
  }

  /**
   * Made anew each time from the gateway's key and the row's random number, so that a copy of the
   * database gives no address away and Settings can still show it.
   */
  #secret(subId: string, relay: string, nonce: string): string {
    return base64urlEncode(
      createHmac("sha256", this.#key)
        .update(JSON.stringify([subId, relay, nonce]))
        .digest(),
    );
  }

  /** The callback behind an address, unless its subscription has expired. */
  find(secret: string | undefined, now: number): CallbackRow | undefined {
    const row = this.#store.findCallback(hashOf(secret ?? ""));
    return row && row.expires_at > now ? row : undefined;
  }

  /**
   * Gives each relay of a subscription an address and takes those of all others back for good.
   * Runs in the transaction that stores the subscription's relays.
   */
  assign(subId: string, relayUrls: string[]): void {
    const wanted = new Set(relayUrls.map(normalizeRelayUrl));
    for (const { relay } of this.#store.listCallbacks(subId)) {
      if (!wanted.delete(relay)) {
        this.#store.deleteCallback(subId, relay);
      }
    }
    for (const relay of wanted) {
      const nonce = randomBytes(32).toString("hex");
      this.#store.insertCallback(subId, relay, nonce, hashOf(this.#secret(subId, relay, nonce)));
    }
  }

  /** The addresses of a subscription, by the relay URLs as its client wrote them. */
  addresses(sub: SubscriptionRow): Record<string, string> {
    const nonces = new Map(this.#store.listCallbacks(sub.id).map((c) => [c.relay, c.nonce]));
    const out: Record<string, string> = {};
    for (const { url } of nonces.size > 0 ? sub.relays.nip9a : []) {
      const relay = normalizeRelayUrl(url);
      const nonce = nonces.get(relay);
      if (nonce !== undefined) {
        out[url] = `${this.#base}${this.#secret(sub.id, relay, nonce)}`;
      }
    }
    return out;
  }

  /**
   * After a change of the gateway's key: the addresses that Settings shows from now on count, the
   * old ones no longer. Returns how many there are.
   */
  renew(): number {
    const all = this.#store.listCallbacks();
    for (const { sub_id, relay, nonce } of all) {
      this.#store.renewCallback(sub_id, relay, hashOf(this.#secret(sub_id, relay, nonce)));
    }
    return all.length;
  }
}
