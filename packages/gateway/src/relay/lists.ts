/**
 * Reads the registered users' own lists on an attached relay (GUIDE §1.2), so that follows and
 * mutes are not as old as the last visit of a client. On the anonymous connection only: what a
 * read grant shows is not to be stored (GUIDE §2.1), and these lists are public.
 *
 * One question at a time, however many people there are, because the posts need the relay's
 * subscriptions more: first the lists as they are, of a few people after the other; then one
 * question for changes since, which stays open. Where the people do not fit into one question,
 * several take turns. A client's own upload stays the first way: whatever goes wrong here only
 * leaves a list as old as it was.
 */
import { KIND, type NostrEvent } from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { SubscriptionRow } from "../db.ts";
import { categoriesOf } from "../opt-in.ts";
import { type EffectiveLimits, type PackedWire, pack } from "./planner.ts";

/**
 * The lists a registration's settings need, and no others: the SDK promises its users that the
 * operator gets the follow list only while a category uses `follows`. The profile (`kind:0`) names the
 * lightning address by which zaps are checked.
 */
export const neededLists = (
  sub: Pick<SubscriptionRow, "preferences" | "relays">,
  config: Pick<GatewayConfig, "zaps">,
): number[] => {
  const { from, public_mute_list } = sub.preferences;
  const categories = categoriesOf(sub.preferences, config);
  const { nip65_read, dm_relays } = sub.relays;
  const senders: unknown[] = typeof from === "object" ? Object.values(from) : [from];
  return [
    ...(senders.includes("follows") ? [KIND.contacts] : []),
    ...(public_mute_list ? [KIND.muteList] : []),
    ...(nip65_read ? [KIND.relayList] : []),
    ...(dm_relays && categories.includes("dm") ? [KIND.dmRelayList] : []),
    ...(categories.includes("zap") ? [KIND.metadata] : []),
  ];
};

/** Replaceable events, so an answer holds at most one of each kind for each person. */
const LISTS_PER_PERSON = 5;
/** Filters in one question, where the relay allows more. */
export const MAX_FILTERS = 50;
/** Bytes that `authors` in place of the planner's `#p` adds to a filter, and some more. */
export const AUTHORS_BYTES = 8;
const HOUR = 3600;
/** After so many failures in a row, a person asked for alone is passed over for this socket. */
const PATIENCE = 5;

interface Person {
  pubkey: string;
  kinds: number[];
  /** Every change up to then is known; `undefined`: the lists were never read. */
  readAt: number | undefined;
}

interface Question {
  id: string;
  people: Person[];
  /** Asks for the lists as they are, not for changes. */
  whole: boolean;
  /** Not the only one there is to ask: it makes room for the next after a while. */
  turns: boolean;
  events: number;
  answered: boolean;
}

export interface ListReaderDeps {
  /** Whether the connection is open and has a subscription to spare. */
  room: () => boolean;
  limits: () => EffectiveLimits;
  maxPubkeysPerFilter: number;
  marginSeconds: number;
  timeoutSeconds: number;
  /** How long a question stays open where several take turns. */
  turnSeconds: number;
  now: () => number;
  req: (id: string, filters: Record<string, unknown>[]) => boolean;
  close: (id: string) => void;
  /** An event of one of the kinds asked for this person; not verified. */
  onList: (event: NostrEvent) => void;
}

/** The questions for lists on one connection, as its watcher drives them. */
export interface ListQuestions {
  /** Whether one is open. */
  readonly open: boolean;
  update(needs: ReadonlyMap<string, { kinds: number[]; again: boolean }>): void;
  ask(): void;
  pause(): void;
  disconnected(): void;
  /** True if it was asked for and its signature holds (outside relays only). */
  onEvent(id: string, raw: unknown): unknown;
  onEose(id: string): void;
  onClosed(id: string): void;
}

export class ListReader implements ListQuestions {
  readonly #d: ListReaderDeps;
  readonly #people = new Map<string, Person>();
  #open: Question | undefined;
  /** People whose lists the relay did not give, although asked for alone. */
  #skipped: Person[] = [];
  /** The one thing waited for: an answer, the end of a turn or of a pause. */
  #timer: NodeJS.Timeout | undefined;
  /** Questions in a row that were refused or not answered. */
  #failures = 0;
  /** The people changed while a question waited for its answer. */
  #changed = false;
  /** A cut answer about changes was already made up for on this socket. */
  #reread = false;
  #seq = 0;

  constructor(deps: ListReaderDeps) {
    this.#d = deps;
  }

  get open(): boolean {
    return this.#open !== undefined;
  }

  /**
   * Who is registered now, and the kinds each needs; `again`: read this person's lists as they
   * are, although they may have been read. Asks only if something changed.
   */
  update(needs: ReadonlyMap<string, { kinds: number[]; again: boolean }>): void {
    let changed = this.#changed;
    for (const pubkey of [...this.#people.keys()]) {
      if (!needs.has(pubkey)) {
        this.#people.delete(pubkey);
        changed = true;
      }
    }
    for (const [pubkey, { kinds, again }] of needs) {
      const p = this.#people.get(pubkey);
      if (again || p?.kinds.join() !== kinds.join()) {
        this.#people.set(pubkey, { pubkey, kinds, readAt: again ? undefined : p?.readAt });
        changed = true;
      }
    }
    // An answer on its way is waited for: many people can come one after the other.
    if (this.#open && !this.#open.answered) {
      this.#changed = changed;
    } else if (changed) {
      this.ask();
    }
  }

  /** Closes the open question, if any, and asks the next. */
  ask(): void {
    this.pause();
    this.#changed = false;
    if (this.#people.size === 0 || !this.#d.room()) {
      return;
    }
    const all = [...this.#people.values()];
    const unread = all.filter((p) => p.readAt === undefined);
    const whole = unread.length > 0;
    const id = `ls:${++this.#seq}`;
    const lim = this.#d.limits();
    const maxFilters = Math.min(MAX_FILTERS, lim.maxFilters);
    const questions = pack(
      (whole ? unread : all).map((p) => ({
        ref: p,
        pubkey: p.pubkey,
        kinds: p.kinds,
        since: whole ? 0 : (p.readAt as number) - this.#d.marginSeconds,
      })),
      {
        maxPubkeysPerFilter: this.#d.maxPubkeysPerFilter,
        maxFilters,
        maxMessageLength: lim.maxMessageLength - AUTHORS_BYTES * maxFilters,
        // So few that no answer is cut, and fewer after each question that failed.
        maxUnitsPerWire: whole
          ? Math.max(1, Math.floor(lim.truncationCap / LISTS_PER_PERSON / 2 ** this.#failures))
          : undefined,
        idFor: () => id,
      },
    );
    // The people who waited longest.
    const oldest = (q: PackedWire<Person>) => Math.min(...q.filters.map((f) => f.since));
    const next = questions.reduce((a, b) => (oldest(b) < oldest(a) ? b : a));
    const filters = next.filters.map((f) => ({
      kinds: f.kinds,
      authors: f.pubkeys,
      ...(whole ? {} : { since: f.since }),
    }));
    if (!this.#d.req(id, filters)) {
      return;
    }
    this.#open = {
      id,
      people: next.filters.flatMap((f) => f.entries),
      whole,
      turns: questions.length > 1,
      events: 0,
      answered: false,
    };
    this.#wait(this.#d.timeoutSeconds, () => this.#failed());
  }

  /** Closes the open question and asks nothing until `ask` or a change of people. */
  pause(): void {
    clearTimeout(this.#timer);
    const q = this.#open;
    this.#open = undefined;
    if (q) {
      this.#d.close(q.id);
      if (q.answered) {
        for (const p of q.people) {
          p.readAt = this.#d.now();
        }
      }
    }
  }

  /** The socket is gone: a new one starts afresh, with the changes since. */
  disconnected(): void {
    this.pause();
    for (const p of this.#skipped.splice(0)) {
      p.readAt = undefined;
    }
    this.#failures = 0;
    this.#reread = false;
  }

  onEvent(id: string, raw: unknown): void {
    const q = this.#open;
    const e = raw as Partial<NostrEvent> | undefined;
    if (q?.id !== id) {
      return;
    }
    q.events++;
    if (this.#people.get(String(e?.pubkey))?.kinds.includes(Number(e?.kind))) {
      this.#d.onList(raw as NostrEvent);
    }
  }

  onEose(id: string): void {
    const q = this.#open;
    if (q?.id !== id || q.answered) {
      return;
    }
    clearTimeout(this.#timer);
    this.#failures = 0;
    if (!q.whole && !this.#reread && q.events >= this.#d.limits().truncationCap) {
      // The relay may have left out the older changes: read these people's lists whole.
      this.#reread = true;
      for (const p of q.people) {
        p.readAt = undefined;
      }
      this.ask();
      return;
    }
    q.answered = true;
    if (q.whole || this.#changed) {
      this.ask();
    } else if (q.turns) {
      this.#wait(this.#d.turnSeconds, () => this.ask());
    }
  }

  onClosed(id: string): void {
    if (this.#open?.id === id) {
      this.#failed();
    }
  }

  /** Refused, or no answer in time: a pause, twice as long each time, at most an hour. */
  #failed(): void {
    const q = this.#open;
    this.pause();
    const only = q?.whole && q.people.length === 1 ? q.people[0] : undefined;
    if (only && this.#failures >= PATIENCE) {
      // The others do not wait for one whose lists the relay cannot give. Changes still come.
      only.readAt = this.#d.now();
      this.#skipped.push(only);
    }
    const pause = Math.min(HOUR, this.#d.timeoutSeconds * 2 ** this.#failures);
    this.#failures++;
    this.#wait(pause, () => this.ask());
  }

  #wait(seconds: number, then: () => void): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(then, seconds * 1000);
    this.#timer.unref();
  }
}
