/**
 * Bridge proof checks (NIP-WP "Bridges", GUIDE §1.9): fetch the bridge key document under
 * the endpoint rules and keep a copy for at most a day. A `pubkey` the copy does not list makes
 * the gateway look again, but at most once in five minutes: anybody can sign a proof with a key
 * of their own, and the bridge must not get a request for each. While there is no copy and the
 * bridge cannot be reached, it looks once a minute.
 */
import {
  BRIDGE_WELL_KNOWN_PATH,
  type BridgeKeyDocument,
  type BridgeProof,
  bridgeKeyDocumentSchema,
  validate,
  verifyBridgeProof,
} from "@nostr-push/protocol";
import { type NetPolicy, safeRequest } from "./net.ts";

export type ProofResult = { ok: true } | { ok: false; status: 422 | 503; retryAfter?: number };

export type KeyFetcher = (origin: string) => Promise<BridgeKeyDocument>;

export const httpKeyFetcher =
  (policy: NetPolicy): KeyFetcher =>
  async (origin) => {
    const res = await safeRequest(
      `${origin}${BRIDGE_WELL_KNOWN_PATH}`,
      { method: "GET", headers: { Accept: "application/json" } },
      policy,
    );
    if (res.status !== 200) {
      throw new Error(`bridge key document ${res.status}`);
    }
    const doc = JSON.parse(res.body.toString("utf8")) as unknown;
    const v = validate<BridgeKeyDocument>(bridgeKeyDocumentSchema, doc);
    if (!v.ok) {
      throw new Error("bridge key document unparsable");
    }
    return v.value;
  };

const DAY = 86400;
/** Between two looks for a key the copy does not list (seconds). */
const LOOK_AGAIN = 300;
/** The same, and `Retry-After`, where there is no copy to answer from (seconds). */
const RETRY = 60;

interface Copy {
  pubkeys: string[];
  at: number;
  /** The last look for a key this copy did not list, and whether the bridge answered. */
  look?: { at: number; failed: boolean };
}

export class BridgeVerifier {
  readonly #fetch: KeyFetcher;
  readonly #copies = new Map<string, Copy>();
  /** Fetches on their way, shared by everybody who waits for the same bridge. */
  readonly #fetching = new Map<string, Promise<Copy>>();
  /** When a bridge without a copy could not be reached. */
  readonly #failed = new Map<string, number>();
  readonly #now: () => number;

  constructor(fetcher: KeyFetcher, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#fetch = fetcher;
    this.#now = now;
  }

  #fetchOnce(origin: string, look?: Copy["look"]): Promise<Copy> {
    const running = this.#fetching.get(origin);
    if (running) {
      return running;
    }
    const next = this.#fetch(origin)
      .then(({ pubkeys }) => {
        const copy: Copy = { pubkeys, at: this.#now(), ...(look ? { look } : {}) };
        this.#copies.set(origin, copy);
        return copy;
      })
      .finally(() => this.#fetching.delete(origin));
    this.#fetching.set(origin, next);
    return next;
  }

  /** The bridge's keys to judge `pubkey` by, or the seconds after which to ask again. */
  async #keys(origin: string, pubkey: string): Promise<string[] | number> {
    const copy = this.#copies.get(origin);
    if (!copy || this.#now() - copy.at >= DAY) {
      const failed = this.#failed.get(origin);
      const rest = failed === undefined ? 0 : failed + RETRY - this.#now();
      if (rest > 0) {
        return rest;
      }
      return this.#fetchOnce(origin).then(
        (c) => c.pubkeys,
        () => {
          this.#failed.set(origin, this.#now());
          return RETRY;
        },
      );
    }
    if (copy.pubkeys.includes(pubkey)) {
      return copy.pubkeys;
    }
    const wait = copy.look ? copy.look.at + LOOK_AGAIN - this.#now() : 0;
    if (wait > 0 && !this.#fetching.has(origin)) {
      // The key may be a new one the bridge could not tell us about: not a refusal for good.
      return copy.look?.failed ? wait : copy.pubkeys;
    }
    const look = { at: this.#now(), failed: false };
    copy.look = look;
    return this.#fetchOnce(origin, look).then(
      (c) => c.pubkeys,
      () => {
        look.failed = true;
        return LOOK_AGAIN;
      },
    );
  }

  async check(
    proof: BridgeProof | undefined,
    req: { endpoint: string; vapidPublicKey: string; recipient: string; p256dh: string },
  ): Promise<ProofResult> {
    if (!proof) {
      return { ok: false, status: 422 };
    }
    const keys = await this.#keys(new URL(req.endpoint).origin, proof.pubkey);
    if (typeof keys === "number") {
      return { ok: false, status: 503, retryAfter: keys };
    }
    const r = verifyBridgeProof(proof, req, { listedPubkeys: keys, now: this.#now() });
    return r.ok ? { ok: true } : { ok: false, status: 422 };
  }
}
