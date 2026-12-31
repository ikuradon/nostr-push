/**
 * The sign-in at a relay (NIP-42): asks a signer, waits for a while, and checks what comes back
 * before it is sent. The state table is in `docs/spec-notes.md`, "The sign-in".
 */
import { isEventShape, KIND, type NostrEvent, unixNow, verifyEvent } from "@nostr-push/protocol";
import { type AuthSigner, SignerRefused } from "../signer.ts";

/** Seconds between the signer's clock and ours. */
const MAX_SKEW = 60;

/** Why there is no signed answer. The text is for the user, and names nothing. */
export class SignInFailed extends Error {
  readonly reason: "silent" | "refused" | "invalid";

  constructor(reason: SignInFailed["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Who signs in on a connection, and when they may be asked. */
export interface SignIn {
  /**
   * The signer is a person's: they may have to tap. A sign-in the relay accepted holds as long as the
   * connection, so a further challenge is answered only once the relay refuses something, and one that
   * could not be answered is tried again later (`RelayConnection.retrySignIn`).
   */
  readonly sparing: boolean;
  /** Whether the signer may be asked now; `fresh`: about a challenge that has just come. */
  may(fresh: boolean): boolean;
  /** Why not, or what went wrong the last time. */
  readonly message: string;
  /** Rejects with `SignInFailed`. `signal`: the relay or the challenge is not there any more. */
  answer(relay: string, challenge: string, signal: AbortSignal): Promise<NostrEvent>;
  /** What the relay said to the answer. */
  settled(accepted: boolean): void;
}

/**
 * The event if it is what was asked for, without anything a signer may have added to it. A signer that
 * answers with another event has a fault, or wants us to publish something.
 */
const checked = (
  event: unknown,
  pubkey: string,
  relay: string,
  challenge: string,
): NostrEvent | undefined => {
  const tags = [
    ["relay", relay],
    ["challenge", challenge],
  ];
  if (
    !isEventShape(event) ||
    event.pubkey !== pubkey ||
    event.kind !== KIND.clientAuth ||
    event.content !== "" ||
    Math.abs(event.created_at - unixNow()) > MAX_SKEW ||
    JSON.stringify(event.tags) !== JSON.stringify(tags) ||
    !verifyEvent(event)
  ) {
    return undefined;
  }
  const { id, created_at, kind, content, sig } = event;
  return { id, pubkey, created_at, kind, tags, content, sig };
};

/** Asks a signer once. */
export const askSigner = async (
  signer: AuthSigner,
  relay: string,
  challenge: string,
  timeoutMs: number,
): Promise<NostrEvent> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("late")), timeoutMs);
    timer.unref();
  });
  let answer: unknown;
  try {
    answer = await Promise.race([signer.signIn(relay, challenge), late]);
  } catch (e) {
    // Not its words: they may name the signer, or what it was asked.
    throw e instanceof SignerRefused
      ? new SignInFailed("refused", "your signer refused to sign in at this relay")
      : new SignInFailed("silent", "your signer did not answer");
  } finally {
    clearTimeout(timer);
  }
  const event = checked(answer, signer.pubkey, relay, challenge);
  if (!event) {
    throw new SignInFailed("invalid", "your signer signed something else than it was asked for");
  }
  return event;
};

/** The gateway itself, at a relay it belongs to: with its own key, whenever it is asked. */
export class OwnSignIn implements SignIn {
  readonly sparing = false;
  readonly message = "the gateway could not sign";
  readonly #signer: AuthSigner;
  readonly #timeoutMs: number;

  constructor(signer: AuthSigner, timeoutMs: number) {
    this.#signer = signer;
    this.#timeoutMs = timeoutMs;
  }

  may(): boolean {
    return true;
  }

  answer(relay: string, challenge: string): Promise<NostrEvent> {
    return askSigner(this.#signer, relay, challenge, this.#timeoutMs).catch(() => {
      throw new SignInFailed("silent", this.message);
    });
  }

  settled(): void {}
}
