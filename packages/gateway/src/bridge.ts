/**
 * Bridge proof checks (NIP-WP "Bridges", GUIDE §1.9): fetch the bridge key document under
 * the endpoint rules and keep a copy for at most a day. A `pubkey` the copy does not list makes
 * the gateway look again, but at most once in five minutes: anybody can sign a proof with a key
 * of their own, and the bridge must not get a request for each. While there is no copy and the
 * bridge cannot be reached, it looks once a minute.
 *
 * With `ACCEPT_BRIDGES` the origin may be one nobody listed, which a stranger names: how many such
 * hosts are looked at is limited, and so is what is sent there before somebody answers.
 */
import {
  BRIDGE_WELL_KNOWN_PATH,
  type BridgeKeyDocument,
  type BridgeProof,
  bridgeKeyDocumentSchema,
  matchPushOrigin,
  type PushOrigin,
  validate,
  verifyBridgeProof,
} from "@nostr-push/protocol";
import { rateLimiter } from "./http/server.ts";
import { type NetPolicy, safeRequest } from "./net.ts";

export type ProofResult = { ok: true } | { ok: false; status: 422 | 503; retryAfter?: number };

export type KeyFetcher = (origin: string) => Promise<BridgeKeyDocument>;

/** Room for some two hundred keys: a bridge has one, and two while it changes them. */
const MAX_DOCUMENT_BYTES = 16 * 1024;

export const httpKeyFetcher =
  (policy: NetPolicy, totalTimeoutMs?: number): KeyFetcher =>
  async (origin) => {
    const res = await safeRequest(
      `${origin}${BRIDGE_WELL_KNOWN_PATH}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        maxResponseBytes: MAX_DOCUMENT_BYTES,
        ...(totalTimeoutMs === undefined ? {} : { totalTimeoutMs }),
      },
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
/** Hosts nobody listed that are looked at for the first time, in a minute. */
const FIRST_LOOKS = { perClient: 10, inAll: 60 };
/** Documents remembered at once; the one used longest ago goes first. */
const MAX_COPIES = 1000;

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
  readonly #mayLook = {
    client: rateLimiter(FIRST_LOOKS.perClient),
    anybody: rateLimiter(FIRST_LOOKS.inAll),
  };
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
        this.#keep(origin, copy);
        return copy;
      })
      .finally(() => this.#fetching.delete(origin));
    this.#fetching.set(origin, next);
    return next;
  }

  /** Insertion order doubles as the order of use. */
  #keep(origin: string, copy: Copy): void {
    this.#copies.delete(origin);
    this.#copies.set(origin, copy);
    if (this.#copies.size > MAX_COPIES) {
      this.#copies.delete(this.#copies.keys().next().value as string);
    }
  }

  #noteFailure(origin: string): void {
    const now = this.#now();
    for (const [other, at] of this.#failed) {
      if (at + RETRY <= now) {
        this.#failed.delete(other);
      }
    }
    this.#failed.set(origin, now);
  }

  /**
   * The bridge's keys to judge `pubkey` by, or the seconds after which to ask again. `stranger` is
   * the client that names an origin nobody listed.
   */
  async #keys(origin: string, pubkey: string, stranger?: string): Promise<string[] | number> {
    const copy = this.#copies.get(origin);
    if (!copy || this.#now() - copy.at >= DAY) {
      const failed = this.#failed.get(origin);
      const rest = failed === undefined ? 0 : failed + RETRY - this.#now();
      if (rest > 0) {
        return rest;
      }
      if (
        stranger !== undefined &&
        !copy &&
        !this.#fetching.has(origin) &&
        !(this.#mayLook.client(stranger) && this.#mayLook.anybody(""))
      ) {
        return RETRY;
      }
      return this.#fetchOnce(origin).then(
        (c) => c.pubkeys,
        () => {
          this.#noteFailure(origin);
          return RETRY;
        },
      );
    }
    this.#keep(origin, copy);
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
    stranger?: string,
  ): Promise<ProofResult> {
    if (!proof) {
      return { ok: false, status: 422 };
    }
    const keys = await this.#keys(new URL(req.endpoint).origin, proof.pubkey, stranger);
    if (typeof keys === "number") {
      return { ok: false, status: 503, retryAfter: keys };
    }
    const r = verifyBridgeProof(proof, req, { listedPubkeys: keys, now: this.#now() });
    return r.ok ? { ok: true } : { ok: false, status: 422 };
  }
}

/** A name with a dot at its end is the same host. */
const hostOf = (endpoint: string): string => new URL(endpoint).hostname.replace(/\.$/, "");

/** Whether the endpoint is at one of `hosts` or below one, on whatever port. */
export const atHost = (endpoint: string, hosts: readonly string[]): boolean => {
  const host = hostOf(endpoint);
  return hosts.some((h) => host === h || host.endsWith(`.${h}`));
};

/**
 * Whether `PUSH_ORIGINS` leaves the endpoint's origin out: since `ACCEPT_BRIDGES` anybody can bring
 * as many of these as they like. Without `PUSH_ORIGINS` no origin is known from any other.
 */
export const isUnlisted = (endpoint: string, pushOrigins: PushOrigin[] | undefined): boolean =>
  pushOrigins !== undefined && !matchPushOrigin(endpoint, pushOrigins);

const HOUR = 3600;
/** One phone with a few accounts. More would let a single one use up the room of its bridge. */
const OPEN_PER_ENDPOINT = 5;
const MAX_KEYS = 10000;

/**
 * Activation pushes of the last hour to bridges nobody listed that no activation followed yet.
 * They are bounded for each host, and kept in memory: a restart begins anew.
 */
export class OpenActivations {
  readonly #perHost: number;
  readonly #sent = new Map<string, number[]>();

  constructor(perHost: number) {
    this.#perHost = perHost;
  }

  /** Counts one more, or says in how many seconds there is room for it. */
  open(endpoint: string, now: number): number {
    const limits = [
      [endpoint, OPEN_PER_ENDPOINT],
      [hostOf(endpoint), this.#perHost],
    ] as const;
    const recent = (key: string) => (this.#sent.get(key) ?? []).filter((at) => at > now - HOUR);
    for (const [key, limit] of limits) {
      const sent = recent(key);
      const oldest = sent[sent.length - limit];
      if (oldest !== undefined) {
        return oldest + HOUR - now;
      }
    }
    for (const [key] of limits) {
      const sent = [...recent(key), now];
      this.#sent.delete(key);
      this.#sent.set(key, sent);
      if (this.#sent.size > MAX_KEYS) {
        this.#sent.delete(this.#sent.keys().next().value as string);
      }
    }
    return 0;
  }

  /** An activation followed. */
  close(endpoint: string): void {
    this.#sent.get(endpoint)?.pop();
    this.#sent.get(hostOf(endpoint))?.pop();
  }
}
