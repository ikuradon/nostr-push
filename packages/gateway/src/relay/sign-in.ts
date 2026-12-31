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

/** After silence, a wrong answer, or a sign-in the relay did not take: seconds until the next question. */
const FIRST_WAIT = 300;
const LONGEST_WAIT = 6 * 3600;
/** Whatever a relay does, its user is asked so often at once, and then once in so many seconds. */
const AT_ONCE = 6;
const REFILL = 600;

const TOO_OFTEN = "this relay asks for a sign-in more often than your signer is asked here";
const NOT_TAKEN = "the relay did not take the sign-in";
/** A challenge is a random word. Something longer is for the signer's owner to wonder about. */
const LONGEST_CHALLENGE = 1024;
const TOO_LONG = "what this relay wants signed is too long for a sign-in";

/**
 * The user of a personal gateway at one relay (GUIDE §1.15). Their signer may be a phone that has to be
 * unlocked, so it is asked once at a time and seldom: less and less where it does not help, and after a
 * no not before its user is there (`userIsThere`). It outlives the connections to the relay.
 */
export class PersonSignIn implements SignIn {
  readonly sparing = true;
  readonly #signer: AuthSigner;
  readonly #d: SignInDeps;
  /** The question that has no answer yet, also if the relay has gone meanwhile. */
  #open: Promise<unknown> | undefined;
  #left = AT_ONCE;
  #filledAt: number;
  #askedAt = Number.NEGATIVE_INFINITY;
  #wait = 0;
  #until = 0;
  #refused = false;
  #there = false;
  #why = "";

  constructor(signer: AuthSigner, deps: SignInDeps) {
    this.#signer = signer;
    this.#d = deps;
    this.#filledAt = deps.now();
  }

  get message(): string {
    return this.#why || TOO_OFTEN;
  }

  may(fresh: boolean): boolean {
    if (this.#there) {
      return true;
    }
    const now = this.#d.now();
    const more = Math.floor((now - this.#filledAt) / REFILL);
    this.#left = Math.min(AT_ONCE, this.#left + more);
    this.#filledAt += more * REFILL;
    return (
      !this.#refused &&
      this.#left > 0 &&
      (now >= this.#until || (fresh && now - this.#askedAt >= FIRST_WAIT))
    );
  }

  async answer(relay: string, challenge: string, signal: AbortSignal): Promise<NostrEvent> {
    // One question at a time. The challenge of the one before is not good any more, and those that came
    // in between are dropped here.
    const waited = this.#open !== undefined;
    while (this.#open) {
      await this.#open;
    }
    if (signal.aborted || (waited && !this.may(true))) {
      throw new SignInFailed("silent", this.message);
    }
    this.#there = false;
    if (challenge.length > LONGEST_CHALLENGE) {
      this.#failed(TOO_LONG);
      throw new SignInFailed("invalid", TOO_LONG);
    }
    this.#left = Math.max(0, this.#left - 1);
    this.#askedAt = this.#d.now();
    const question = askSigner(this.#signer, relay, challenge, this.#d.timeoutMs);
    this.#open = question.then(
      () => this.#ended("signed"),
      (e: unknown) => {
        const { reason, message } = e as SignInFailed;
        this.#ended(reason);
        this.#failed(message);
      },
    );
    return question;
  }

  settled(accepted: boolean): void {
    if (accepted) {
      this.#wait = 0;
      this.#until = 0;
      this.#why = "";
    } else {
      this.#failed(NOT_TAKEN);
    }
  }

  /** They tapped something: what was given up is asked for at once. */
  userIsThere(): void {
    this.#there = this.#open === undefined;
  }

  #ended(result: "signed" | SignInFailed["reason"]): void {
    this.#open = undefined;
    this.#refused = result === "refused";
    this.#d.onQuestion(result);
  }

  #failed(why: string): void {
    this.#wait = Math.min(LONGEST_WAIT, this.#wait === 0 ? FIRST_WAIT : 2 * this.#wait);
    this.#until = this.#d.now() + this.#wait;
    this.#why = why;
  }
}

export interface SignInDeps {
  now: () => number;
  /** How long a signer has for its answer (ms). */
  timeoutMs: number;
  /** For the count of questions: with their result, and without a relay or a person. */
  onQuestion: (result: "signed" | SignInFailed["reason"]) => void;
}

/**
 * The signers of the people a gateway may sign in as. That is one person today, and nothing here counts
 * on it. Whoever comes, changes or goes is told on (`onChange`), and what was signed in as them ends.
 */
export class SignIns {
  readonly #d: SignInDeps & { serves: (pubkey: string) => boolean };
  readonly #people = new Map<string, { signer: AuthSigner; at: Map<string, PersonSignIn> }>();
  onChange: (pubkey: string) => void = () => {};

  constructor(deps: SignInDeps & { serves: (pubkey: string) => boolean }) {
    this.#d = deps;
  }

  /** From now on this signer is asked for its person, in place of the one before. */
  set(signer: AuthSigner): void {
    if (!this.#d.serves(signer.pubkey)) {
      throw new Error("this gateway does not sign in for that person");
    }
    this.#people.set(signer.pubkey, { signer, at: new Map() });
    this.onChange(signer.pubkey);
  }

  /** The user ended it: every connection that is signed in as them closes at once. */
  remove(pubkey: string): void {
    if (this.#people.delete(pubkey)) {
      this.onChange(pubkey);
    }
  }

  has(pubkey: string): boolean {
    return this.#people.has(pubkey);
  }

  /** The sign-in of a person at a relay, the same for as long as their signer is. */
  at(relay: string, pubkey: string): PersonSignIn | undefined {
    const person = this.#people.get(pubkey);
    if (!person) {
      return undefined;
    }
    const known = person.at.get(relay) ?? new PersonSignIn(person.signer, this.#d);
    person.at.set(relay, known);
    return known;
  }

  /** The person is at their device: what their signer left open or refused is asked again now. */
  userIsThere(pubkey: string): void {
    for (const signIn of this.#people.get(pubkey)?.at.values() ?? []) {
      signIn.userIsThere();
    }
  }
}
