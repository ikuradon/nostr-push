/**
 * The remote signer of the person a personal gateway is for (NIP-46, GUIDE §1.15): how the two are paired,
 * what is kept of it, and how it ends.
 *
 * Kept are the key this gateway is known to the signer by, the signer's key and its relays. Whoever has the
 * first can sign in as the person until they take that back at the signer, so it is sealed with the
 * gateway's own key: a copy of the database alone is not enough. The secret of an address is not kept, it
 * is good for one pairing.
 */
import { randomBytes } from "node:crypto";
import { generateSecretKey, getPublicKey, tryNormalizeRelayUrl } from "@nostr-push/protocol";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { createNostrConnectURI } from "nostr-tools/nip46";
import type { GatewayConfig } from "./config.ts";
import type { Store } from "./db.ts";
import type { Logger } from "./log.ts";
import { type LineDeps, SignerLine } from "./nip46.ts";
import { isBlocked } from "./relay/blocked.ts";
import { checkRelayUrl } from "./relay/connection.ts";
import type { SignIns } from "./relay/sign-in.ts";
import { type AuthSigner, QUESTION_SECONDS, SignerRefused, signInTemplate } from "./signer.ts";

/**
 * All the gateway asks to be allowed. Not to open messages: NIP-46 cannot narrow that to a sender or a
 * kind, so it would open every one.
 */
export const PERMISSION = "sign_event:22242";

const DAY = 86400;
/** Relays of a signer that are used, the first ones it names. */
const MAX_RELAYS = 5;
/** Nobody waits so long for an answer (`askSigner`), but a late one says that somebody is there. */
const OPEN_MS = QUESTION_SECONDS * 1000;

/** Why there is no pairing. The message is for the person who tries, and names nothing. */
export class PairingFailed extends Error {
  readonly reason: keyof typeof FAILURES;

  constructor(reason: keyof typeof FAILURES) {
    super(FAILURES[reason]);
    this.reason = reason;
  }
}

const FAILURES = {
  "not-for-one": "this gateway is not for one person, and signs in as nobody",
  "key-file":
    "this gateway signs in with something else already: take OWNER_KEY_FILE away, then pair",
  address: "this is no address of a signer: it begins with bunker:// and names a key and relays",
  relays: "none of these relays can be used: they have to be wss:// at a public address",
  unreachable: "none of the signer's relays can be used now: they do not answer, or want a sign-in",
  silent:
    "your signer did not answer. Its address is good for one try: take a new one, and keep the signer open",
  refused: "your signer said no",
  stranger: "this signer signs as somebody else than the OWNER of this gateway",
  ended: "this try was ended before your signer had answered",
} as const;

/** The usable relays among those a signer or a person names. */
const usable = (urls: readonly unknown[], config: GatewayConfig): string[] => {
  const relays = urls.flatMap((raw) => {
    const url = typeof raw === "string" ? tryNormalizeRelayUrl(raw) : undefined;
    try {
      if (url !== undefined && !isBlocked(url, config.blockedRelays)) {
        // The address a name leads to is looked at with each connection.
        checkRelayUrl(url, config.allowInsecureEndpoints);
        return [url];
      }
    } catch {
      // Not public, or not encrypted.
    }
    return [];
  });
  return [...new Set(relays)].slice(0, MAX_RELAYS);
};

/** `bunker://<key>?relay=…&secret=…`, as a signer shows it. */
const bunkerAddress = (address: string): { signer: string; relays: string[]; secret: string } => {
  const text = address.trim();
  const [, signer] = /^bunker:\/\/([0-9a-f]{64})\/?(?:\?|$)/i.exec(text) ?? [];
  if (signer === undefined) {
    throw new PairingFailed("address");
  }
  const params = new URLSearchParams(text.slice(text.indexOf("?") + 1));
  return {
    signer: signer.toLowerCase(),
    relays: params.getAll("relay"),
    secret: params.get("secret") ?? "",
  };
};

/** Signs sign-ins, and can ask its line for nothing else but where the signer wants to be asked. */
class RemoteSigner implements AuthSigner {
  readonly pubkey: string;
  readonly #line: SignerLine;
  readonly #now: () => number;
  /** Takes the relays as the signer names them, whatever is among them. */
  readonly #onRelays: (relays: unknown[]) => void;
  #movedAt = Number.NEGATIVE_INFINITY;

  constructor(
    pubkey: string,
    line: SignerLine,
    now: () => number,
    onRelays: (relays: unknown[]) => void,
  ) {
    this.pubkey = pubkey;
    this.#line = line;
    this.#now = now;
    this.#onRelays = onRelays;
  }

  get reachable(): boolean {
    return this.#line.reachable;
  }

  userIsThere(): void {
    this.#line.wake();
  }

  remind(relay: string): void {
    this.#line.remind(relay);
  }

  async signIn(relay: string, challenge: string): Promise<unknown> {
    const template = JSON.stringify(signInTemplate(relay, challenge));
    const answer = await this.#line.ask("sign_event", [template], OPEN_MS, relay);
    // It is awake.
    void this.askForRelays();
    try {
      return JSON.parse(answer);
    } catch {
      // No event: whoever checks it says so.
      return undefined;
    }
  }

  /** Once a day at most: a signer may leave a relay, and tells only those who ask. */
  async askForRelays(): Promise<void> {
    if (this.#now() - this.#movedAt < DAY) {
      return;
    }
    this.#movedAt = this.#now();
    try {
      const relays: unknown = JSON.parse(await this.#line.ask("switch_relays", [], OPEN_MS));
      if (Array.isArray(relays)) {
        this.#onRelays(relays);
      }
    } catch {
      // Many signers do not know the question.
    }
  }
}

export interface PairingsDeps extends LineDeps {
  store: Store;
  signIns: SignIns;
  logger: Logger;
  /** A signer has been paired. */
  onPaired?: () => void;
}

/** What a setup page has to know. */
export interface PairingState {
  /** Since when there is a signer (unix seconds), if there is one. */
  since: number | undefined;
  /** Whether it can be asked now: one of its relays is there. It may sleep all the same. */
  reachable: boolean;
  /** A try to pair is under way. */
  trying: boolean;
  /**
   * An `https:` address the signer wants its person to open, to confirm something (`auth_url`). It is the
   * signer's word: to be shown as text and a link, and opened by nobody but the person.
   */
  page: string | undefined;
}

export class Pairings {
  readonly #d: PairingsDeps;
  /** The signer that is there, for the one person there is today. */
  #paired: { line: SignerLine; signer: RemoteSigner; since: number } | undefined;
  #trying: SignerLine | undefined;

  constructor(deps: PairingsDeps) {
    this.#d = deps;
  }

  get state(): PairingState {
    const { line, since } = this.#paired ?? {};
    return {
      since,
      reachable: line?.reachable ?? false,
      trying: this.#trying !== undefined,
      page: this.#trying?.page ?? line?.page,
    };
  }

  /** At the start: the signer is there as before, and is asked nothing for it. */
  resume(): void {
    const { config, store, signIns, logger } = this.#d;
    const { owner } = config;
    const row = owner === undefined ? undefined : store.getPairing(owner);
    if (owner === undefined || !row) {
      return;
    }
    if (signIns.has(owner)) {
      throw new Error(
        "OWNER_KEY_FILE and a paired signer are both there: take the file away, or end the pairing first",
      );
    }
    const key = this.#unseal(row.client_key);
    if (!key) {
      store.deletePairing(owner);
      logger.warn("the signer has to be paired anew after a gateway key change");
      return;
    }
    this.#use(owner, new SignerLine(this.#d, key, row.relays, row.signer), row.created_at);
  }

  /** Pairs with the signer behind a `bunker://` address. Rejects with `PairingFailed`. */
  async pair(address: string): Promise<void> {
    const owner = this.#owner();
    const { signer, relays: named, secret } = bunkerAddress(address);
    const relays = this.#usable(named);
    const { name, origin, timing } = this.#d.config;
    const key = generateSecretKey();
    let line: SignerLine;
    try {
      line = new SignerLine(this.#d, key, relays, signer);
    } catch {
      // Hex digits, and no key.
      throw new PairingFailed("address");
    }
    await this.#try(owner, relays, key, line, async (forMs) => {
      if (!(await line.whenReachable(timing.signerTimeoutSeconds * 1000))) {
        throw new PairingFailed("unreachable");
      }
      const said = await line.ask(
        "connect",
        [signer, secret, PERMISSION, JSON.stringify({ name, url: origin })],
        forMs,
      );
      if (said !== "ack" && (secret === "" || said !== secret)) {
        throw new PairingFailed("refused");
      }
      return signer;
    });
  }

  /**
   * An address (`nostrconnect://`) for the person to open or scan in their signer, which then answers at one
   * of these relays. `paired` is settled once it has, or not in time, or another try has taken its place.
   */
  offer(named: readonly string[]): { address: string; paired: Promise<void> } {
    const owner = this.#owner();
    const relays = this.#usable(named);
    const { name, origin } = this.#d.config;
    const secret = randomBytes(16).toString("hex");
    const key = generateSecretKey();
    const line = new SignerLine(this.#d, key, relays);
    const paired = this.#try(owner, relays, key, line, (forMs) => line.expect(secret, forMs));
    // Whoever only shows the address need not wait for it.
    paired.catch(() => {});
    const address = createNostrConnectURI({
      clientPubkey: line.clientPubkey,
      relays,
      secret,
      perms: [PERMISSION],
      name,
      url: origin,
    });
    return { address, paired };
  }

  /**
   * The end, whether the signer hears of it or not: the key it knows us by is gone, and every connection
   * that was signed in as the person closes.
   */
  unpair(): void {
    const { config, store, signIns, logger } = this.#d;
    this.#giveUp();
    const { owner } = config;
    const was = this.#paired;
    this.#paired = undefined;
    if (owner !== undefined && (was || store.getPairing(owner))) {
      store.deletePairing(owner);
      logger.info("signer unpaired");
    }
    if (was) {
      signIns.remove(was.signer.pubkey);
      goodbye(was.line);
    }
  }

  /** Ends a try that is under way. The signer that is there stays. */
  stopTrying(): void {
    this.#giveUp();
  }

  /** Another process, which could not reach this one, may have deleted the pairing: then it is over. */
  noticeEnd(): void {
    if (this.#paired && !this.#d.store.getPairing(this.#paired.signer.pubkey)) {
      this.unpair();
    }
  }

  stop(): void {
    this.#giveUp();
    this.#paired?.line.stop();
  }

  #giveUp(): void {
    const line = this.#trying;
    this.#trying = undefined;
    line?.stop();
  }

  /** Whom a signer can be paired for. */
  #owner(): string {
    const { config, signIns } = this.#d;
    if (config.owner === undefined) {
      throw new PairingFailed("not-for-one");
    }
    if (signIns.has(config.owner) && !this.#paired) {
      throw new PairingFailed("key-file");
    }
    return config.owner;
  }

  #usable(named: readonly string[]): string[] {
    const relays = usable(named, this.#d.config);
    if (relays.length === 0) {
      throw new PairingFailed("relays");
    }
    return relays;
  }

  /** One try at a time. `greet` ends with the key of a signer that has accepted us. */
  async #try(
    owner: string,
    relays: string[],
    key: Uint8Array,
    line: SignerLine,
    greet: (forMs: number) => Promise<string>,
  ): Promise<void> {
    const before = this.#trying;
    this.#trying = line;
    before?.stop();
    const forMs = this.#d.config.timing.pairingSeconds * 1000;
    let signer: string | undefined;
    try {
      signer = await greet(forMs);
      if ((await line.ask("get_public_key", [], forMs)) !== owner) {
        throw new PairingFailed("stranger");
      }
      if (this.#trying !== line) {
        throw new PairingFailed("ended");
      }
    } catch (e) {
      const ended = this.#trying !== line;
      if (!ended) {
        this.#trying = undefined;
      }
      if (signer === undefined) {
        line.stop();
      } else {
        goodbye(line);
      }
      if (e instanceof PairingFailed && !ended) {
        throw e;
      }
      throw new PairingFailed(ended ? "ended" : e instanceof SignerRefused ? "refused" : "silent");
    }
    this.#trying = undefined;
    this.#keep(owner, key, line, signer, relays);
  }

  #keep(owner: string, key: Uint8Array, line: SignerLine, signer: string, relays: string[]): void {
    const { store, logger, now } = this.#d;
    const before = this.#paired?.line;
    const since = now();
    store.savePairing({
      pubkey: owner,
      client_key: this.#seal(key),
      signer,
      relays,
      created_at: since,
    });
    const paired = this.#use(owner, line, since);
    logger.info("signer paired");
    this.#d.onPaired?.();
    if (before) {
      goodbye(before);
    }
    void paired.askForRelays();
  }

  #use(owner: string, line: SignerLine, since: number): RemoteSigner {
    const { config, store, signIns, now } = this.#d;
    const signer = new RemoteSigner(owner, line, now, (named) => {
      const relays = usable(named, config);
      // Without a usable one among them it is left where it can be asked.
      if (relays.length > 0 && this.#paired?.line === line) {
        store.setPairingRelays(owner, relays);
        line.moveTo(relays);
      }
    });
    this.#paired = { line, signer, since };
    signIns.set(signer);
    return signer;
  }

  #sealing(): Uint8Array {
    const { secretKey } = this.#d.config;
    return getConversationKey(secretKey, getPublicKey(secretKey));
  }

  #seal(key: Uint8Array): string {
    return encrypt(Buffer.from(key).toString("hex"), this.#sealing());
  }

  #unseal(sealed: string): Uint8Array | undefined {
    try {
      return new Uint8Array(Buffer.from(decrypt(sealed, this.#sealing()), "hex"));
    } catch {
      return undefined;
    }
  }
}

/** A courtesy: the signer can forget us. Nobody waits for its answer, and the key is not kept for it. */
const goodbye = (line: SignerLine): void => {
  line.ask("logout", [], OPEN_MS).catch(() => {});
  line.stop();
};
