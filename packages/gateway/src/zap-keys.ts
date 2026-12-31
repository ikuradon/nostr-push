/**
 * Whose signature makes a zap receipt a true one (NIP-57, GUIDE §1.3): the key in the document of the
 * user's lightning address. Anybody can sign a receipt, so without that document no zap is told.
 *
 * It is read ahead and kept for a day, in memory: the server at the address is to see that somebody here
 * has it, and not when they are paid. A restart reads anew. Whoever registers names that server, so it is
 * asked at most once in five minutes for each address, whatever comes, and a push waits for it no longer
 * than three seconds.
 */
import { isLowerHex, type NostrEvent } from "@nostr-push/protocol";
import { bech32, bytesOf } from "./bech32.ts";
import { rateLimiter } from "./http/server.ts";
import { checkUrl, type NetPolicy, safeRequest } from "./net.ts";

/** The key in the document at `url`, or `null` if the server there signs no zaps. */
export type ZapKeyFetcher = (url: string) => Promise<string | null>;

const MAX_DOCUMENT_BYTES = 64 * 1024;
const FETCH_MS = 10_000;

export const httpZapKeyFetcher =
  (policy: NetPolicy): ZapKeyFetcher =>
  async (url) => {
    const res = await safeRequest(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        maxResponseBytes: MAX_DOCUMENT_BYTES,
        totalTimeoutMs: FETCH_MS,
      },
      policy,
    );
    const doc: unknown = res.status === 200 ? JSON.parse(res.body.toString("utf8")) : undefined;
    if (typeof doc !== "object" || doc === null || !("callback" in doc)) {
      // An error of the server also comes with status 200.
      throw new Error("no document of a lightning address");
    }
    const { allowsNostr, nostrPubkey } = doc as Record<string, unknown>;
    const key = typeof nostrPubkey === "string" ? nostrPubkey.toLowerCase() : undefined;
    return allowsNostr === true && isLowerHex(key, 32) ? key : null;
  };

/** `name@domain` (LUD-16). */
const LIGHTNING_ADDRESS = /^([a-z0-9._+-]+)@([a-z0-9.-]+)$/;

const wellKnown = (address: unknown): string | undefined => {
  const [, name, domain] = LIGHTNING_ADDRESS.exec(String(address).trim().toLowerCase()) ?? [];
  return name && `https://${domain}/.well-known/lnurlp/${name}`;
};

/** What `lud06` holds: the URL itself, packed as bech32 (LUD-01). */
const unpacked = (lnurl: unknown): string | undefined => {
  const { prefix, words = [] } = bech32(String(lnurl).trim()) ?? {};
  return prefix === "lnurl" ? bytesOf(words).toString("utf8") : undefined;
};

/**
 * Where a profile (`kind:0`) says that its user is paid. `lud16` comes first: it is what people see and
 * change, and an old `lud06` often stays behind it.
 */
const addressesIn = (profile: NostrEvent | undefined): string[] => {
  try {
    const { lud16, lud06 } = JSON.parse(profile?.content ?? "") as Record<string, unknown>;
    return [wellKnown(lud16), unpacked(lud06)].filter((url) => url !== undefined);
  } catch {
    // No profile, or one that is no JSON.
    return [];
  }
};

/** Where the document lies that a profile names, if it may be asked there. */
export const zapDocumentOf = (
  profile: NostrEvent | undefined,
  policy: NetPolicy,
): string | undefined => {
  try {
    const url = checkUrl(addressesIn(profile)[0] ?? "", policy);
    // Nobody is to have the gateway knock at the ports of others.
    return url.port === "" || policy.allowInsecure ? url.href : undefined;
  } catch {
    // An address nobody may be sent to.
    return undefined;
  }
};

/**
 * Whether the `lnurl` of a zap request (NIP-57) names an address that is not in the profile. A server signs
 * the receipts of all who have an address there, so its key does not say which of them was paid. The tag is
 * optional, and clients write it in more than one way: one that cannot be read counts as left out.
 */
export const isForAnother = (
  profile: NostrEvent | undefined,
  lnurl: string | undefined,
): boolean => {
  const comparable = (url: string) => URL.parse(url)?.href.toLowerCase();
  const paid = comparable(wellKnown(lnurl) ?? unpacked(lnurl) ?? "");
  return paid !== undefined && !addressesIn(profile).some((url) => comparable(url) === paid);
};

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Between two questions for the same document, answered or not (seconds). */
const ASK_AGAIN = 300;
/** Read ahead: a copy is replaced before its day is over, and a server that is away is tried hourly. */
const RENEW_AFTER = 23 * HOUR;
/** Documents read ahead in one go, once a minute: many people have theirs on the same server. */
const AHEAD = 20;
/**
 * Questions a minute because of receipts, for one person (with a burst) and for all: enough for what an
 * outage of a few hours held up, which comes at once.
 */
const BY_RECEIPTS = { perPerson: 1, burst: 5, inAll: 300 };
/** So long a push waits for a document, counted from the question on. */
export const WAIT_MS = 3000;

interface Address {
  /** Of the last answer. */
  copy?: { key: string | null; at: number };
  askedAt: number;
  /** The question on its way, and the end of the wait for it. */
  asking?: Promise<unknown>;
}

export interface ZapKeysDeps {
  fetch: ZapKeyFetcher;
  now: () => number;
  onAnswer: (result: "read" | "failed") => void;
}

export class ZapKeys {
  readonly #d: ZapKeysDeps;
  readonly #addresses = new Map<string, Address>();
  readonly #mayAsk = {
    person: rateLimiter(BY_RECEIPTS.perPerson, BY_RECEIPTS.burst),
    anybody: rateLimiter(BY_RECEIPTS.inAll),
  };

  constructor(deps: ZapKeysDeps) {
    this.#d = deps;
  }

  /** Whether `pubkey` signs the zaps of `person` at `url`; `undefined`: that cannot be found out now. */
  async signs(url: string, pubkey: string, person: string): Promise<boolean | undefined> {
    if (this.#copy(url)?.key === pubkey) {
      return true;
    }
    // Also with a copy: the server may have a new key.
    const { askedAt, asking } = this.#addresses.get(url) ?? {};
    if (asking) {
      await asking;
    } else if (
      (askedAt === undefined || this.#d.now() - askedAt >= ASK_AGAIN) &&
      this.#mayAsk.person(person) &&
      this.#mayAsk.anybody("")
    ) {
      await this.#ask(url);
    }
    const copy = this.#copy(url);
    return copy && copy.key === pubkey;
  }

  /** Reads ahead what the people here have in use, and forgets the rest. At the start and once a minute. */
  readAhead(urls: ReadonlySet<string>): void {
    const now = this.#d.now();
    for (const [url, { askedAt }] of this.#addresses) {
      // Not at once: who changes their address to and fro is not to have it asked each time.
      if (!urls.has(url) && now - askedAt >= ASK_AGAIN) {
        this.#addresses.delete(url);
      }
    }
    const due = [...urls].filter((url) => {
      const { copy, askedAt } = this.#addresses.get(url) ?? {};
      return (
        now - (copy?.at ?? Number.NEGATIVE_INFINITY) >= RENEW_AFTER &&
        now - (askedAt ?? Number.NEGATIVE_INFINITY) >= HOUR
      );
    });
    for (const url of due.slice(0, AHEAD)) {
      void this.#ask(url);
    }
  }

  #copy(url: string): Address["copy"] {
    const { copy } = this.#addresses.get(url) ?? {};
    return copy && this.#d.now() - copy.at < DAY ? copy : undefined;
  }

  /** Asks, and is done with the answer or after `WAIT_MS`. A later answer still counts for the next. */
  #ask(url: string): Promise<unknown> {
    const { copy } = this.#addresses.get(url) ?? {};
    const address: Address = { ...(copy ? { copy } : {}), askedAt: this.#d.now() };
    this.#addresses.set(url, address);
    const answer = this.#d.fetch(url).then(
      (key) => {
        address.copy = { key, at: this.#d.now() };
        this.#d.onAnswer("read");
      },
      () => this.#d.onAnswer("failed"),
    );
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise((resolve) => {
      timer = setTimeout(resolve, WAIT_MS);
    });
    address.asking = Promise.race([answer, patience]).finally(() => {
      clearTimeout(timer);
      delete address.asking;
    });
    return address.asking;
  }
}
