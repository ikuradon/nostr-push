/**
 * Bridge proof checks (NIP-WP "Bridges", GUIDE §1.9): fetch the bridge key document under
 * the endpoint rules, cache it for at most a day, refetch once on an unknown `pubkey`.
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

const DAY_MS = 86400 * 1000;

export class BridgeVerifier {
  readonly #fetch: KeyFetcher;
  readonly #cache = new Map<string, { doc: BridgeKeyDocument; at: number }>();
  readonly #now: () => number;

  constructor(fetcher: KeyFetcher, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#fetch = fetcher;
    this.#now = now;
  }

  async #keys(origin: string, refresh: boolean): Promise<BridgeKeyDocument> {
    const c = this.#cache.get(origin);
    if (c && !refresh && Date.now() - c.at < DAY_MS) {
      return c.doc;
    }
    const doc = await this.#fetch(origin);
    this.#cache.set(origin, { doc, at: Date.now() });
    return doc;
  }

  async check(
    proof: BridgeProof | undefined,
    req: { endpoint: string; vapidPublicKey: string; recipient: string; p256dh: string },
  ): Promise<ProofResult> {
    if (!proof) {
      return { ok: false, status: 422 };
    }
    const origin = new URL(req.endpoint).origin;
    let doc: BridgeKeyDocument;
    try {
      doc = await this.#keys(origin, false);
      if (!doc.pubkeys.includes(proof.pubkey)) {
        doc = await this.#keys(origin, true);
      }
    } catch {
      return { ok: false, status: 503, retryAfter: 60 };
    }
    const r = verifyBridgeProof(proof, req, { listedPubkeys: doc.pubkeys, now: this.#now() });
    return r.ok ? { ok: true } : { ok: false, status: 422 };
  }
}
