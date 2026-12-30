/**
 * Reads the registered users' own lists on an outside relay (GUIDE §1.14): once a day, for many
 * people in one question, and only what is newer than the list held. No question stays open, as on
 * an attached relay (`lists.ts`): each user has several relays, and a list that is a day old at
 * most is good enough where the client brings the newest one itself.
 */
import type { NostrEvent } from "@nostr-push/protocol";
import { AUTHORS_BYTES, type ListQuestions, MAX_FILTERS } from "./lists.ts";
import { type EffectiveLimits, pack } from "./planner.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** One list of one person. */
interface Wanted {
  pubkey: string;
  kind: number;
  /** Older ones are not asked for. */
  since: number;
  askedAt: number | undefined;
}

export interface ListRoundsDeps {
  /** Whether the connection is open and has a subscription to spare. */
  room: () => boolean;
  limits: () => EffectiveLimits;
  maxPubkeysPerFilter: number;
  marginSeconds: number;
  timeoutSeconds: number;
  now: () => number;
  /** `created_at` of the oldest copy held of a person's list; `undefined` if one is missing. */
  held: (pubkey: string, kind: number) => number | undefined;
  /** How much longer the relay may take, because it is still bringing something else (ms). */
  answering: () => number;
  req: (id: string, filters: Record<string, unknown>[]) => boolean;
  close: (id: string) => void;
  /** An event of one of the kinds asked for this person; not verified. Whether it holds. */
  onList: (event: NostrEvent) => boolean;
}

export class ListRounds implements ListQuestions {
  readonly #d: ListRoundsDeps;
  readonly #lists = new Map<string, Wanted>();
  #open: { id: string; lists: Wanted[] } | undefined;
  #timer: NodeJS.Timeout | undefined;
  /** Questions in a row that were refused or not answered. */
  #failures = 0;
  #seq = 0;

  constructor(deps: ListRoundsDeps) {
    this.#d = deps;
  }

  get open(): boolean {
    return this.#open !== undefined;
  }

  update(needs: ReadonlyMap<string, { kinds: number[]; again: boolean }>): void {
    for (const [key, { pubkey, kind }] of this.#lists) {
      if (!needs.get(pubkey)?.kinds.includes(kind)) {
        this.#lists.delete(key);
      }
    }
    for (const [pubkey, { kinds, again }] of needs) {
      for (const kind of kinds) {
        const key = `${pubkey} ${kind}`;
        if (again || !this.#lists.has(key)) {
          const held = this.#d.held(pubkey, kind);
          const since = held === undefined ? 0 : held + 1;
          this.#lists.set(key, { pubkey, kind, since, askedAt: undefined });
        }
      }
    }
    // A pause after a refusal is kept.
    if (this.#failures === 0) {
      this.ask();
    }
  }

  /** Asks for the lists whose day is over, one question after the other. */
  ask(): void {
    if (this.#open) {
      return;
    }
    clearTimeout(this.#timer);
    if (this.#lists.size === 0 || !this.#d.room()) {
      return;
    }
    const now = this.#d.now();
    const due = [...this.#lists.values()].filter(
      ({ askedAt }) => askedAt === undefined || now - askedAt >= DAY,
    );
    if (due.length === 0) {
      this.#wait(HOUR);
      return;
    }
    const lim = this.#d.limits();
    const maxFilters = Math.min(MAX_FILTERS, lim.maxFilters);
    const id = `ls:${++this.#seq}`;
    const [question] = pack(
      due.map((w) => ({ ref: w, pubkey: w.pubkey, kinds: [w.kind], since: w.since })),
      {
        maxPubkeysPerFilter: this.#d.maxPubkeysPerFilter,
        maxFilters,
        maxMessageLength: lim.maxMessageLength - AUTHORS_BYTES * maxFilters,
        // Lists are replaceable events, one for each person and kind: such an answer is never cut.
        maxUnitsPerWire: Math.max(1, Math.floor(lim.truncationCap / 2 ** this.#failures)),
        idFor: () => id,
      },
    );
    const filters = (question?.filters ?? []).map((f) => ({
      kinds: f.kinds,
      authors: f.pubkeys,
      ...(f.since > 0 ? { since: f.since } : {}),
    }));
    if (!question || !this.#d.req(id, filters)) {
      return;
    }
    this.#open = { id, lists: question.filters.flatMap((f) => f.entries) };
    this.#wait(this.#d.timeoutSeconds, () => this.#overdue());
  }

  #overdue(): void {
    const more = this.#d.answering();
    if (more > 0) {
      this.#wait(more / 1000, () => this.#overdue());
    } else {
      this.#failed();
    }
  }

  pause(): void {
    clearTimeout(this.#timer);
    if (this.#open) {
      this.#d.close(this.#open.id);
      this.#open = undefined;
    }
  }

  disconnected(): void {
    this.pause();
    this.#failures = 0;
  }

  onEvent(id: string, raw: unknown): boolean {
    const e = raw as Partial<NostrEvent> | undefined;
    return (
      this.#open?.id === id &&
      this.#lists.has(`${e?.pubkey} ${e?.kind}`) &&
      this.#d.onList(raw as NostrEvent)
    );
  }

  onEose(id: string): void {
    if (this.#open?.id !== id) {
      return;
    }
    const now = this.#d.now();
    for (const w of this.#open.lists) {
      w.askedAt = now;
      w.since = now - this.#d.marginSeconds;
    }
    this.#failures = 0;
    this.pause();
    this.ask();
  }

  onClosed(id: string): void {
    if (this.#open?.id === id) {
      this.#failed();
    }
  }

  /**
   * Refused, or no answer in time: a pause of 30 seconds, twice as long each time, at most an hour;
   * after ten in a row a day. Of its own, because a relay may show posts and no lists.
   */
  #failed(): void {
    this.pause();
    const wait = 2 * this.#d.timeoutSeconds * 2 ** this.#failures++;
    this.#wait(this.#failures >= 10 ? DAY : Math.min(HOUR, wait));
  }

  #wait(seconds: number, then: () => void = () => this.ask()): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(then, seconds * 1000);
    this.#timer.unref();
  }
}
