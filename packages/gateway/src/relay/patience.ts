/**
 * When an outside relay is asked again after it refused, was away or never was a relay (GUIDE
 * §1.14, pure). Nobody there agreed to be read, so a refusal is heeded, and silence is met with
 * less and less asking. Attached relays keep the short back-off of `connection.ts`.
 */
import type { GroupState } from "./watcher.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;
/** After the first refusal, and the first failure at an address that never answered. */
const FIRST = 30;
/** Refusals in a row after which a relay is asked once a day. */
const REFUSALS = 10;
/** Attempts at an address that never answered like a relay, before it is left alone for a day. */
const ATTEMPTS = 3;
const SILENCE = 3 * DAY;
/**
 * So long a connection with an answer has to hold until its loss counts as the first one. Some relays
 * and proxies end each after a minute.
 */
const GOOD = 30;
/** Between two looks whether there is a connection to spare for a host. */
const LOOK_AGAIN = 60;

const NO_CONNECTION: GroupState = { state: "disconnected", message: null };
const notCovered = (message: string): GroupState => ({ state: "not-covered", message });
const NO_RELAY = notCovered(
  "nothing at this address answers like a relay; this server tries it once a day",
);
const SILENT = notCovered("this relay has been silent for days; this server tries it once a day");
const CROWDED = notCovered("this server has enough connections to this host");
export const FLOOD = "this relay sends more than this server takes";

/** Words of a relay that does not want us (now). `auth-required:` is dealt with where it comes. */
const REFUSAL = /\b(?:blocked|rate[- ]?limit(?:ed|ing)?|restricted)\b/i;

export const isRefusal = (text: string): boolean =>
  !text.startsWith("auth-required:") && REFUSAL.test(text);

export class Patience {
  /** No connection and no new question before then (gateway clock). */
  until = 0;
  /** What the relay's users are told while there is no connection. */
  state: GroupState = NO_CONNECTION;
  /** It has answered like a relay, now or before the gateway's last start. */
  known: boolean;
  /** It was tried since the last start. */
  tried = false;
  readonly #now: () => number;
  readonly #random: () => number;
  #refusals = 0;
  /** End and length of the last wait after a refusal. */
  #refused = { until: 0, wait: 0 };
  /** Connections in a row that failed or did not hold. */
  #misses = 0;
  /** When the connection there is came about. */
  #openedAt: number | undefined;
  #answeredAt: number | undefined;
  #silentSince: number | undefined;

  constructor(known: boolean, now: () => number, random: () => number = Math.random) {
    this.known = known;
    this.#now = now;
    this.#random = random;
  }

  get waits(): boolean {
    return this.#now() < this.until;
  }

  /** Whether the next attempt is so far away that somebody else can have the relay's place. */
  get rests(): boolean {
    return this.until - this.#now() > HOUR * 1.25;
  }

  /** Nothing to remember: a relay that is wanted again one day begins like this. */
  get untroubled(): boolean {
    return !this.waits && this.#refusals === 0 && this.#misses === 0;
  }

  opened(): void {
    this.#openedAt = this.#now();
  }

  /** It answered a question. */
  answered(): void {
    this.known = true;
    this.#answeredAt = this.#now();
    this.#silentSince = undefined;
    const { until, wait } = this.#refused;
    if (this.#refusals > 0 && this.#answeredAt - until >= Math.min(HOUR, wait)) {
      this.#refusals = 0;
    }
  }

  /**
   * The relay does not want us, at least not now. `retryAfter` in seconds, as it said. False for what
   * was on its way: one burst of questions is refused once.
   */
  refused(state: GroupState, retryAfter = 0): boolean {
    if (this.waits) {
      return false;
    }
    if (!this.known && ++this.#misses >= ATTEMPTS) {
      // Any web server refuses what it does not know.
      this.#wait(DAY, NO_RELAY);
      return true;
    }
    this.#refusals++;
    const own =
      this.#refusals >= REFUSALS ? DAY : Math.min(HOUR, FIRST * 2 ** (this.#refusals - 1));
    const wait = Math.max(own, Math.min(DAY, retryAfter));
    this.#wait(wait, state);
    this.#refused = { until: this.until, wait };
    return true;
  }

  /** No connection came about, or it was lost. */
  missed(): void {
    const opened = this.#openedAt;
    this.#openedAt = undefined;
    if (this.waits) {
      // We hung up, or it did after it refused.
      return;
    }
    const now = this.#now();
    if (opened !== undefined && (this.#answeredAt ?? 0) >= opened && now - opened >= GOOD) {
      this.#misses = 0;
    }
    this.#misses++;
    this.#silentSince ??= now;
    if (!this.known) {
      const wait = this.#misses >= ATTEMPTS ? DAY : FIRST * 2 ** (this.#misses - 1);
      this.#wait(wait, wait === DAY ? NO_RELAY : NO_CONNECTION);
    } else if (now - this.#silentSince >= SILENCE) {
      this.#wait(DAY, SILENT);
    } else {
      this.#wait(Math.min(HOUR, 2 ** (this.#misses - 1)), NO_CONNECTION);
    }
  }

  /** Its own description says that it is not for us. */
  closedToUs(message: string): void {
    this.known = true;
    this.#wait(DAY, { state: "auth-required", message });
  }

  /** There are enough connections to its host. */
  crowded(): void {
    this.#wait(LOOK_AGAIN, CROWDED);
  }

  /** By chance a little longer, so that not everybody comes back at once, and never earlier. */
  #wait(seconds: number, state: GroupState): void {
    this.until = this.#now() + seconds * (1 + this.#random() / 4);
    this.state = state;
  }
}
