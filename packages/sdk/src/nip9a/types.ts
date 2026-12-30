/** Public types of the NIP-9A entry (`@nostr-push/sdk/nip9a`). */
import type { FilterGroup, NostrEvent } from "@nostr-push/protocol";
import type { NostrPush, NostrPushCoreOptions, PushState } from "../manager/types.ts";
import type { Outcome } from "../outcome.ts";
import type { Verifier } from "../verifier.ts";

/** A relay's `OK`: its second value and its text. */
export interface PublishAnswer {
  ok: boolean;
  message?: string;
}

/** What the user is asked to agree to. */
export interface SignatureAsk {
  /**
   * How many signatures the signer will be asked for at most, those for the push server included
   * (with `switch` only those for the relays: the move signs as it does without them). A sign-in
   * at a relay (NIP-42) by the app's own `publish` or `readBack` is not among them.
   */
  signatures: number;
  /** The relays a registration is signed for. */
  relays: string[];
  /** `connect`: `connectRelays()`; `categories`: they changed; `switch`: `switchGateway`. */
  reason: "connect" | "categories" | "switch";
}

/** What the app does for the SDK: the SDK itself neither publishes nor opens a dialog. */
export interface Nip9aHooks {
  /**
   * Sends `event` to `relay` alone and answers with the relay's `OK`. The event carries a
   * secret address: never send it to another relay, store it in a cache other code reads, or log
   * it. `interactive: false`: nobody tapped, so a sign-in the signer would ask about must fail
   * instead. Ends with `signal` (after 15 s). What it throws counts as "no answer" and is dropped.
   */
  publish(
    relay: string,
    event: NostrEvent,
    opts: { interactive: boolean; signal: AbortSignal },
  ): Promise<PublishAnswer>;
  /** Tells the user how many signatures follow; only `true` goes on. */
  confirmSignatures(ask: SignatureAsk): boolean | Promise<boolean>;
  /**
   * Reads the user's own registration back from `relay`, signed in as the user (such a relay
   * shows it to nobody else). `null`: the relay has none; `undefined`: it could not be read,
   * and the relay's `OK` counts. Asked only after a tap.
   */
  readBack?(
    relay: string,
    filter: { kinds: number[]; authors: string[]; "#d": string[] },
    opts: { signal: AbortSignal },
  ): Promise<NostrEvent | null | undefined>;
}

/** Options with `nip9a: true`. */
export type Nip9aPushOptions = NostrPushCoreOptions & Nip9aHooks & { nip9a: true };

/** Why a relay does not have the current registration. */
export type Nip9aProblem =
  /** The signer refused or did not answer. */
  | "signature"
  /** The relay said no (`message`). */
  | "refused"
  /** The relay could not be asked, or did not answer. */
  | "noAnswer"
  /** The relay said yes, but `readBack` found another registration or none. */
  | "notHeld"
  /** The relay no longer says that it calls push servers. */
  | "notOffered"
  /** The push server gave out another address: the relay needs a new registration. */
  | "address";

export interface Nip9aRelayState {
  url: string;
  /**
   * `missing`: no registration there; `pending`: the relay took one and the push server waits for
   * its check; `on`: it calls; `degraded`: its last call was wrong (`message`).
   */
  state: "missing" | "pending" | "on" | "degraded";
  /** What arrives through it now: `public` (everything but DMs) and `dm`. */
  covers: FilterGroup[];
  /** Enabled groups it does not cover (yet). */
  pending: FilterGroup[];
  problem: Nip9aProblem | null;
  /** The relay's or the push server's own words, as text. */
  message: string | null;
}

/**
 * `unknown`: not looked yet; `notOffered`: this push server takes no calls from relays;
 * `noRelays`: none of the user's relays can call (the normal answer today); `off`: some could,
 * the user has not connected them; `incomplete`: connected, but something is not covered;
 * `on`: every relay covers everything enabled.
 */
export type Nip9aStatus = "unknown" | "notOffered" | "noRelays" | "off" | "incomplete" | "on";

/** `state.nip9a`. Never contains the secret address. */
export interface Nip9aState {
  status: Nip9aStatus;
  /** One sentence for the user; `id` is the status, `en` the default text. */
  statement: { id: Nip9aStatus; en: string };
  relays: Nip9aRelayState[];
  /**
   * How many signatures `connectRelays()` would ask for now. With `on` and more than 0 the relays
   * still send something the user turned off (it is not shown), or one is not wanted any more.
   */
  signatures: number;
  /** A registration runs (or waits for `confirmSignatures`). */
  busy: boolean;
}

/** The state with `nip9a: true`; `nip9a` is `null` unless `status` is `on`. */
export interface Nip9aPushState extends PushState {
  nip9a: Nip9aState | null;
}

export interface ConnectResult {
  /** Relays that took the current registration. */
  done: string[];
  /** The others; `state.nip9a.relays` says why. */
  missing: string[];
}

/** `NostrPush` with the relays that call the push server. */
export interface Nip9aPush extends Omit<NostrPush, "state" | "getSnapshot" | "subscribe"> {
  readonly state: Nip9aPushState;
  getSnapshot(): Nip9aPushState;
  subscribe(listener: (state: Nip9aPushState) => void): () => void;
  /**
   * Registers the push server at the user's relays that can call it. From a tap, after the app
   * showed `NIP9A_STATEMENTS`; `confirmSignatures` is asked before the first signature. Also
   * finishes what is missing. `ok` once the push server gave out the addresses, also when some
   * relays are `missing`; `cancelled` when the user did not agree.
   */
  connectRelays(): Promise<Outcome<ConnectResult>>;
  /**
   * Takes the addresses back (two signatures for the push server). Nothing is published: the
   * relays get `404` at their next call and forget the registration. `disable()` ends it too.
   */
  disconnectRelays(): Promise<Outcome>;
}

/** What `nip9aSwitch` needs. */
export type Nip9aSwitchOptions = Nip9aHooks & {
  /** Checks what the signers return. */
  verifier: Verifier;
  /** Bound on one signer call (ms, default 120000). */
  signTimeoutMs?: number;
};
