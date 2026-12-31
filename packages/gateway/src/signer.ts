/**
 * Whoever signs in at relays (NIP-42). A signer can do nothing else: it makes `kind:22242` for a relay
 * and a challenge as one pubkey, and no other part of the gateway can ask it for more.
 */
import {
  type EventTemplate,
  finalizeEvent,
  getPublicKey,
  KIND,
  unixNow,
} from "@nostr-push/protocol";

/** So long a question to sign in may still be answered (seconds), though nobody waits for it by then. */
export const QUESTION_SECONDS = 300;

export interface AuthSigner {
  /** As whom it signs. */
  readonly pubkey: string;
  /**
   * The signed event, however long it takes: whoever asks has a limit, and checks what comes
   * (`relay/sign-in.ts`). Rejects with `SignerRefused` if a person said no; any other failure counts
   * as no answer. The challenge is the relay's and not for a log.
   */
  signIn(relay: string, challenge: string): Promise<unknown>;
  /** False while no question would get to it: then it is asked none. Absent: it is always there. */
  readonly reachable?: boolean;
  /** It signs by itself: there is no person it could wear out. */
  readonly tireless?: boolean;
  /** Its person is at their device now. */
  userIsThere?(): void;
  /**
   * Sends the newest question about a relay that has no answer yet once more, for a signer that was not there
   * to hear it. Absent: this one always hears.
   */
  remind?(relay: string): void;
}

/** The person behind the signer said no. They are not asked again until they are there. */
export class SignerRefused extends Error {}

/** What a signer signs, and nothing else. */
export const signInTemplate = (relay: string, challenge: string): EventTemplate => ({
  kind: KIND.clientAuth,
  created_at: unixNow(),
  tags: [
    ["relay", relay],
    ["challenge", challenge],
  ],
  content: "",
});

/** Signs with a secret key it has itself, and gives to nobody. */
export class KeySigner implements AuthSigner {
  readonly pubkey: string;
  readonly tireless = true;
  readonly #key: Uint8Array;

  constructor(key: Uint8Array) {
    this.#key = key;
    this.pubkey = getPublicKey(key);
  }

  async signIn(relay: string, challenge: string): Promise<unknown> {
    return finalizeEvent(signInTemplate(relay, challenge), this.#key);
  }
}
