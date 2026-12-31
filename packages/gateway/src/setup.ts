/**
 * Setting up a personal gateway (GUIDE §1.15): what its page and the admin tool show and do. Who may do
 * it is decided in `http/setup.ts`.
 */
import type { Diagnostics } from "@nostr-push/protocol";
import { nip19 } from "nostr-tools";
import type { GatewayConfig } from "./config.ts";
import type { Store, SubscriptionRow } from "./db.ts";
import { PairingFailed, type Pairings } from "./pairing.ts";
import type { SignIns } from "./relay/sign-in.ts";
import { issueCode } from "./setup-access.ts";

/** `meta` key: a signer has been paired once, so no start prints a code any more. */
const SET_UP = "set_up";
/** How long the page says what came of something (seconds). */
const SAID = 60;
/** Whoever only opens the page is there for their signer so often (seconds). */
const COMES_BY = 60;
/** Relays proposed for an address of ours, if the operator names none. */
const PROPOSED = 2;

export interface SetupRelay {
  url: string;
  /** What it does about posts and about messages, in plain words. */
  posts?: string;
  messages?: string;
  /** It calls this gateway (NIP-9A). */
  calls?: string;
  note?: string;
  needsYou: boolean;
}

export interface SetupState {
  name: string;
  origin: string;
  /** Whose it is, as an `npub`. */
  owner: string;
  /** `other`: it signs in with something it was given at the start, a key file for one. */
  signer: "none" | "remote" | "other";
  /** Of a remote signer: since when (unix seconds), and whether it can be asked now. */
  since?: number;
  reachable: boolean;
  /** Somebody is pairing, with this address of ours if they asked for one. */
  trying: boolean;
  address?: string;
  /** What the signer wants its person to open. Its words, not ours. */
  page?: string;
  /** What came of the last thing they did. */
  said?: { ok: boolean; text: string };
  /** Where a signer could meet us. */
  proposed: string[];
  devices: number;
  relays: SetupRelay[];
}

/** The states of the diagnostics for somebody who has never read of them. */
const WORDS: Record<string, string> = {
  "caught-up": "watched",
  quiet: "watched",
  unverified: "watched, but it may hold something back",
  "auth-required": "needs you",
  rejected: "refuses",
  "not-covered": "not watched",
  "callback-pending": "has not called yet",
  "callback-verified": "calls this server",
  "callback-degraded": "calls, but something is wrong with it",
};
const NOT_YET = "not connected";
const GOOD = [WORDS.quiet, WORDS["callback-verified"]];

const notPaired = (e: unknown): string =>
  `Not paired: ${e instanceof PairingFailed ? e.message : "something went wrong"}.`;

export interface SetupDeps {
  config: GatewayConfig;
  owner: string;
  store: Store;
  pairings: Pairings;
  signIns: SignIns;
  diagnostics: (sub: SubscriptionRow) => Diagnostics;
  now: () => number;
}

export class Setup {
  readonly #d: SetupDeps;
  /** The try that is under way, and its address if that is ours. */
  #tried: { address?: string } | undefined;
  #said: (NonNullable<SetupState["said"]> & { at: number }) | undefined;
  #cameBy = Number.NEGATIVE_INFINITY;

  constructor(deps: SetupDeps) {
    this.#d = deps;
  }

  /**
   * The code for whoever set the gateway up, to be printed at a start, until a signer has been paired.
   * The one before is worth nothing from then on: only its hash is known, so it cannot be printed again.
   */
  firstCode(): string | undefined {
    const { store, signIns, owner } = this.#d;
    if (store.getMeta(SET_UP) !== undefined || signIns.has(owner)) {
      store.dropSetupCodes(true);
      return undefined;
    }
    return issueCode(store, null);
  }

  /** What a code was for is done. Whoever is on the page stays there. */
  paired(): void {
    const { store } = this.#d;
    store.dropSetupCodes();
    store.setMeta(SET_UP, "1");
  }

  state(): SetupState {
    const { config, owner, store, pairings, signIns, now } = this.#d;
    const said = this.#said;
    const { since, reachable, trying, page } = pairings.state;
    const { address } = this.#tried ?? {};
    const { name, origin, signerRelays } = config;
    const other = signIns.has(owner) ? "other" : "none";
    return {
      name,
      origin,
      owner: nip19.npubEncode(owner),
      signer: since !== undefined ? "remote" : other,
      ...(since !== undefined ? { since } : {}),
      reachable,
      trying,
      ...(trying && address !== undefined ? { address } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(said && now() - said.at < SAID ? { said: { ok: said.ok, text: said.text } } : {}),
      proposed: (signerRelays.length > 0
        ? signerRelays
        : (store.getPairing(owner)?.relays ?? [])
      ).slice(0, PROPOSED),
      devices: this.#devices().length,
      relays: this.#relays(),
    };
  }

  /** With the address that the signer shows. What comes of it stands in `state`. */
  pair(address: string): void {
    this.#try(() => ({ paired: this.#d.pairings.pair(address) }));
  }

  /** With an address of ours, for a signer that meets us at these relays. */
  offer(relays: string): void {
    const urls = relays
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((url) => (url.includes("://") ? url : `wss://${url}`));
    this.#try(() => this.#d.pairings.offer(urls));
  }

  #try(begin: () => { address?: string; paired: Promise<void> }): void {
    this.#said = undefined;
    try {
      const tried = begin();
      this.#tried = tried;
      const over = (ok: boolean, text: string) => {
        // Otherwise they have begun anew, or stopped it, and know.
        if (this.#tried === tried) {
          this.#tried = undefined;
          this.#say(ok, text);
        }
      };
      tried.paired.then(
        () => over(true, "Your signer is paired."),
        (e: unknown) => over(false, notPaired(e)),
      );
    } catch (e) {
      this.#say(false, notPaired(e));
    }
  }

  #say(ok: boolean, text: string): void {
    this.#said = { ok, text, at: this.#d.now() };
  }

  stopTrying(): void {
    this.#tried = undefined;
    this.#said = undefined;
    this.#d.pairings.stopTrying();
  }

  unpair(): void {
    this.#tried = undefined;
    this.#d.pairings.unpair();
    this.#say(
      true,
      "The pairing has ended, and this server signs in nowhere as you. Your signer was told if it could be reached. Look there too, and take the right away if this server is still in its list.",
    );
  }

  /** They want their signer to be asked once more, also where it said no. */
  askAgain(): void {
    this.#say(true, "Your signer is being asked. Keep it open for a moment.");
    this.#d.signIns.userIsThere(this.#d.owner);
  }

  /** They have opened the page, so their signer may be at hand. */
  cameBy(): void {
    const now = this.#d.now();
    if (now - this.#cameBy >= COMES_BY) {
      this.#cameBy = now;
      this.#d.signIns.userIsThere(this.#d.owner, false);
    }
  }

  #devices(): SubscriptionRow[] {
    const { store, owner, now } = this.#d;
    return store.listByPubkey(owner).filter((s) => s.status !== "gone" && s.expires_at > now());
  }

  /** The relays of all devices together. Where two differ, the one that is worse off counts. */
  #relays(): SetupRelay[] {
    const relays = new Map<string, SetupRelay>();
    const worse = (known: string | undefined, state: string | undefined) => {
      const word = state === undefined ? undefined : (WORDS[state] ?? NOT_YET);
      return known === undefined || (word !== undefined && GOOD.includes(known)) ? word : known;
    };
    for (const sub of this.#devices()) {
      for (const { url, state, message } of this.#d.diagnostics(sub).relays) {
        const known = relays.get(url) ?? { url, needsYou: false };
        const posts = worse(known.posts, state.public);
        const messages = worse(known.messages, state.dm);
        const calls = worse(known.calls, state.callback);
        const note = known.note ?? message ?? undefined;
        relays.set(url, {
          url,
          ...(posts !== undefined ? { posts } : {}),
          ...(messages !== undefined ? { messages } : {}),
          ...(calls !== undefined ? { calls } : {}),
          ...(note !== undefined ? { note } : {}),
          needsYou: [posts, messages].includes(WORDS["auth-required"]),
        });
      }
    }
    return [...relays.values()];
  }
}
