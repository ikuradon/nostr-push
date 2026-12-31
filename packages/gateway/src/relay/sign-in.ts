/**
 * The sign-in at a relay (NIP-42): asks a signer, waits for a while, and checks what comes back
 * before it is sent. The state table is in `docs/spec-notes.md`, "The sign-in".
 */
import { isEventShape, KIND, type NostrEvent, unixNow, verifyEvent } from "@nostr-push/protocol";
import { type AuthSigner, QUESTION_SECONDS, SignerRefused } from "../signer.ts";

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
  /**
   * Whether the signer may be asked now; `fresh`: about a challenge that has just come, and not because we
   * have connected.
   */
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

const REFUSED = "your signer refused to sign in at this relay";

/** Asks a signer once. `onLate`: what it said after all, when nobody waited for it any more. */
export const askSigner = async (
  signer: AuthSigner,
  relay: string,
  challenge: string,
  timeoutMs: number,
  onLate: (result: "signed" | "refused") => void = () => {},
): Promise<NostrEvent> => {
  let timer: NodeJS.Timeout | undefined;
  const asked = signer.signIn(relay, challenge);
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("late"));
      asked.then(
        () => onLate("signed"),
        (e: unknown) => e instanceof SignerRefused && onLate("refused"),
      );
    }, timeoutMs);
    timer.unref();
  });
  let answer: unknown;
  try {
    answer = await Promise.race([asked, late]);
  } catch (e) {
    // Not its words: they may name the signer, or what it was asked.
    throw e instanceof SignerRefused
      ? new SignInFailed("refused", REFUSED)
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
/** For a signer without a person: enough for a relay that ends each connection after a minute. */
const REFILL_TIRELESS = 30;
/** Unanswered questions of one relay that may lie on a phone together. */
const LYING = 2;

const UNREACHABLE = "your signer cannot be reached: none of its relays answers";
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
  readonly #d: PersonDeps;
  /** The question that has no answer yet, also if the relay has gone meanwhile. */
  #open: Promise<unknown> | undefined;
  #left = AT_ONCE;
  #filledAt: number;
  #askedAt = Number.NEGATIVE_INFINITY;
  #wait = 0;
  #until = 0;
  #refused: boolean;
  #there = false;
  #asked = 0;
  /** By their number, when those questions were asked that had no answer in time. */
  readonly #lying = new Map<number, number>();
  /** The newest question they have answered, and what they said. */
  #said = { question: 0, yes: false };
  /** An answer came too late, and was followed by another question at once. */
  #hurried = false;
  #why = "";

  constructor(signer: AuthSigner, deps: PersonDeps) {
    this.#signer = signer;
    this.#d = deps;
    this.#filledAt = deps.now();
    this.#refused = deps.refused;
  }

  get message(): string {
    if (this.#signer.reachable === false) {
      return UNREACHABLE;
    }
    return this.#refused ? REFUSED : this.#why || TOO_OFTEN;
  }

  may(fresh: boolean): boolean {
    if (this.#signer.reachable === false) {
      // It would never hear of it. That is no silence of its person, and no reason to wait for longer.
      return false;
    }
    if (this.#there) {
      return true;
    }
    const now = this.#d.now();
    const refill = this.#signer.tireless ? REFILL_TIRELESS : REFILL;
    const more = Math.floor((now - this.#filledAt) / refill);
    this.#left = Math.min(AT_ONCE, this.#left + more);
    this.#filledAt += more * refill;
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
    const askedAt = this.#d.now();
    this.#askedAt = askedAt;
    const number = ++this.#asked;
    const { timeoutMs } = this.#d;
    const question = askSigner(this.#signer, relay, challenge, timeoutMs, (result) => {
      this.#lying.delete(number);
      this.#late(number, result);
    });
    this.#open = question.then(
      () => this.#ended(number, "signed"),
      (e: unknown) => {
        const { reason, message } = e as SignInFailed;
        if (reason === "silent") {
          this.#lying.set(number, askedAt);
        }
        this.#ended(number, reason);
        this.#failed(message);
      },
    );
    return question;
  }

  settled(accepted: boolean): void {
    if (accepted) {
      this.#wait = 0;
      this.#until = 0;
      this.#hurried = false;
      this.#why = "";
    } else {
      this.#failed(NOT_TAKEN);
    }
  }

  /**
   * They tapped something for it: what was given up is asked for at once, and a no is taken back. If they
   * have only come by (`tapped` is false), a no stays one. Where two questions may wait on their phone
   * already there is no third. Whether they are there nobody knows: a relay need not keep them for an app
   * that was closed. So the newest is sent once more, and the answer to it brings the next (`#late`).
   */
  userIsThere(tapped: boolean): void {
    const now = this.#d.now();
    for (const [number, at] of this.#lying) {
      if (now - at >= QUESTION_SECONDS) {
        this.#lying.delete(number);
      }
    }
    if (tapped) {
      this.#hurried = false;
      this.#setRefused(false);
    }
    if (this.#refused) {
      return;
    }
    if (this.#open === undefined && this.#lying.size < LYING) {
      this.#there = true;
    } else if (tapped) {
      this.#d.remind();
    }
  }

  #ended(question: number, result: "signed" | SignInFailed["reason"]): void {
    this.#open = undefined;
    if (result === "signed" || result === "refused") {
      this.#answered(question, result === "signed");
    }
    this.#d.onQuestion(result);
  }

  /**
   * What they said to a question. False if it does not count: they have said something else to a newer one,
   * and only clear the older one away.
   */
  #answered(question: number, yes: boolean): boolean {
    if (question < this.#said.question && yes !== this.#said.yes) {
      return false;
    }
    this.#said = { question: Math.max(question, this.#said.question), yes };
    this.#setRefused(!yes);
    return true;
  }

  /**
   * An answer to a question that was given up. Its person has found their phone, so they are asked anew at
   * once, once: a signer that is always late would be asked in a circle. A no is a no.
   */
  #late(question: number, result: "signed" | "refused"): void {
    if (this.#answered(question, result === "signed") && result === "signed" && !this.#hurried) {
      this.#hurried = true;
      this.#until = 0;
    }
  }

  #setRefused(refused: boolean): void {
    if (this.#refused !== refused) {
      this.#refused = refused;
      this.#d.onRefused(refused);
    }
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

interface PersonDeps extends SignInDeps {
  /** They said no here before the last start. */
  refused: boolean;
  onRefused: (refused: boolean) => void;
  /** Sends the newest question about this relay to the signer once more. */
  remind: () => void;
}

/** Where people said no, so that no start of the gateway asks them once more. */
export interface Refusals {
  signInRefused(pubkey: string, relay: string): boolean;
  setSignInRefused(pubkey: string, relay: string, refused: boolean): void;
}

interface SignInsDeps extends SignInDeps {
  serves: (pubkey: string) => boolean;
  refusals: Refusals;
}

/**
 * The signers of the people a gateway may sign in as. That is one person today, and nothing here counts
 * on it. Whoever comes, changes or goes is told on (`onChange`), and what was signed in as them ends.
 */
export class SignIns {
  readonly #d: SignInsDeps;
  readonly #people = new Map<string, { signer: AuthSigner; at: Map<string, PersonSignIn> }>();
  onChange: (pubkey: string) => void = () => {};

  constructor(deps: SignInsDeps) {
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
    let known = person.at.get(relay);
    if (!known) {
      const { refusals } = this.#d;
      known = new PersonSignIn(person.signer, {
        ...this.#d,
        refused: refusals.signInRefused(pubkey, relay),
        onRefused: (refused) => refusals.setSignInRefused(pubkey, relay, refused),
        remind: () => person.signer.remind?.(relay),
      });
      person.at.set(relay, known);
    }
    return known;
  }

  /**
   * The person is at their device: what their signer left open is asked again now, and what it refused
   * if they `tapped` for it.
   */
  userIsThere(pubkey: string, tapped = true): void {
    const person = this.#people.get(pubkey);
    person?.signer.userIsThere?.();
    for (const signIn of person?.at.values() ?? []) {
      signIn.userIsThere(tapped);
    }
  }
}
