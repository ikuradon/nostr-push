/**
 * What an outside relay may bring (GUIDE §1.14, pure): so many events and bytes a second, and more
 * at once now and then. Over that it is not read for a moment, which holds it back and loses
 * nothing. The time in milliseconds is given by the caller.
 */
export interface Rates {
  events: number;
  bytes: number;
  /** Events that may come at once in answers to our questions; after them it is `events` as well. */
  answered: number;
}

/** So many seconds' worth may come at once. */
const AT_ONCE = 5;
/** A pause is not shorter: each costs a little too (ms). */
const SHORTEST = 50;

/** A bucket that leaks: what came lately, less what is allowed for the time. */
class Bucket {
  level = 0;
  /** When it ran over; forgotten once half of it is free again, which a relay that floods never lets happen. */
  overSince: number | undefined;
  readonly #rate: number;
  #at = 0;

  readonly #atOnce: number;

  constructor(rate: number, atOnce = rate * AT_ONCE) {
    this.#rate = rate;
    this.#atOnce = atOnce;
  }

  add(n: number, now: number): void {
    this.level = Math.max(0, this.level - ((now - this.#at) / 1000) * this.#rate);
    this.#at = now;
    if (this.level < this.#atOnce / 2) {
      this.overSince = undefined;
    }
    this.level += n;
    if (this.level > this.#atOnce) {
      this.overSince ??= now;
    }
  }

  /** How long until there is room again (ms). */
  get wait(): number {
    const over = this.level - this.#atOnce;
    return over > 0 ? Math.max(SHORTEST, (over / this.#rate) * 1000) : 0;
  }
}

export class Inflow {
  readonly #events: Bucket;
  readonly #bytes: Bucket;
  readonly #answers: Bucket;

  constructor(rates: Rates) {
    this.#events = new Bucket(rates.events);
    this.#bytes = new Bucket(rates.bytes);
    this.#answers = new Bucket(rates.events, rates.answered);
  }

  /** Something came, `asked` for or not. How long not to read on (ms), 0 if the relay may send more. */
  add(asked: boolean, bytes: number, now: number): number {
    this.#events.add(asked ? 0 : 1, now);
    this.#answers.add(asked ? 1 : 0, now);
    this.#bytes.add(bytes, now);
    return Math.max(this.#events.wait, this.#answers.wait, this.#bytes.wait);
  }

  /**
   * How long the relay has been bringing too much (ms). Answers do not count: a relay with many
   * people is not to be left in the middle of what they missed, or that would never end.
   */
  over(now: number): number {
    return now - Math.min(this.#events.overSince ?? now, this.#bytes.overSince ?? now);
  }
}
