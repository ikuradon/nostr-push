/**
 * Reads the new posts of people whom registrations name (`post`, GUIDE §1.16) on one relay: the only
 * questions about somebody who is no user of the gateway. On the anonymous connection alone, so
 * that what rings is what everybody may read, and no relay is told by a sign-in whom somebody watches.
 *
 * All registrations share the questions: a person named by a thousand of them stands there once, with
 * the earliest `since` of theirs, and each registration has its own cut-off on receipt. What is
 * addressed to the users comes first: these questions take the places it leaves free, in as few REQs
 * as they need, and give them back when it wants them or the relay finds the questions too many.
 *
 * What comes is judged in a queue of its own, one registration after the other. A post that a
 * thousand want takes seconds to tell, and a reply that comes after it must not wait for that.
 */
import { ALL_POST_KINDS, isEventShape, type NostrEvent, POST_KINDS } from "@nostr-push/protocol";
import type { AuthorList, Store, SubscriptionRow } from "../db.ts";
import type { Intake } from "../intake.ts";
import type { Logger } from "../log.ts";
import { AUTHORS_BYTES, MAX_FILTERS } from "./lists.ts";
import { count, further, isCut, MAX_PAGES, newTally, PAGE_BYTES, type Tally } from "./pages.ts";
import { Patience } from "./patience.ts";
import { type EffectiveLimits, type PackedWire, type PlanEntry, pack, place } from "./planner.ts";
import type { GroupState } from "./watcher.ts";

/** Somebody whom nobody names any more stands in an open question for so long at most (seconds). */
const NAMED_AFTER_LEAVING = 3600;
/** So many more REQs than needed may be open, before all are asked again in as few as possible. */
const LOOSE = 2;
/** So long a relay that found the questions too many is not tried with more of them (seconds). */
const FEWER = 86400;
/** So long an outside relay is not asked that ended the connection in place of an answer (seconds). */
const AFTER_HANGING_UP = 3600;

// The relay's own words are not passed on: they may repeat a question, and that names people.
const says = (state: string, message: string | null = null): GroupState => ({ state, message });
const NO_ROOM = says("not-covered", "this relay has no room for the question for new posts");
const NO_ANSWER = says("connected", "the relay did not answer the question for new posts");
const REFUSED = says("rejected", "the relay refused the question for new posts");
const SIGN_IN = "the relay asks for a sign-in, and new posts are read without one";

type Question = { timer: NodeJS.Timeout | undefined };

interface Page extends Question {
  /** `undefined` while it waits for a place among the relay's subscriptions. */
  id: string | undefined;
  asked: number;
  until: (number | undefined)[];
}

interface Wire extends Question {
  id: string;
  sentAt: number;
  filters: { kinds: readonly number[]; pubkeys: Set<string>; since: number }[];
  tally: Tally;
  eose: boolean;
  /** The answer was cut, and older posts are asked for. */
  page: Page | undefined;
  /** All that was there has come. */
  covered: boolean;
  /** Since when it names somebody, or asks for kinds, that nobody wants any more. */
  leftAt: number | undefined;
}

interface Registration {
  /** Whom it named, and when. */
  names: ReadonlyMap<string, number>;
  /** Answers and reposts too. */
  all: boolean;
  /** Since when it is read for here: nothing older rings. */
  start: number;
  /** Everything up to then has been read. */
  readTo: number;
  /** Something could not be stored: `readTo` stays, and it is asked for again. */
  failed: boolean;
}

export interface PostReaderDeps {
  relay: string;
  /** In logs. */
  label: string;
  /** Not the gateway's own relay. */
  outside: boolean;
  store: Pick<Store, "getCheckpoint" | "initCheckpoint" | "advanceCheckpoints">;
  intake: Pick<Intake, "process">;
  logger: Logger;
  now: () => number;
  marginSeconds: number;
  seenRetentionSeconds: number;
  maxPubkeysPerFilter: number;
  batchWindowMs: number;
  subscription: (id: string) => SubscriptionRow | undefined;
  limits: () => EffectiveLimits;
  /** Whether the connection is open and the relay wants to be asked. */
  mayAsk: () => boolean;
  /** REQs that may be open. */
  room: () => number;
  roomForPage: () => boolean;
  req: (id: string, filters: Record<string, unknown>[]) => boolean;
  close: (id: string) => void;
  /** Runs `then` if the question has no answer in time. */
  limitTime: (question: Question, then: () => void) => void;
}

export class PostReader {
  readonly #d: PostReaderDeps;
  readonly #subs = new Map<string, Registration>();
  /** Everybody who is named, and by which registrations. */
  readonly #people = new Map<string, Set<string>>();
  readonly #wires = new Map<string, Wire>();
  /** The REQ that asks for somebody, with all kinds or only what is new. */
  readonly #asked = new Map<string, { wire: Wire; all: boolean }>();
  #patience: Patience;
  /** The REQs that this relay was found to take, and how long that is believed. */
  #cap = { wires: Number.POSITIVE_INFINITY, until: 0 };
  /** When it was last planned, not everybody found a place. */
  #full = false;
  #timer: NodeJS.Timeout | undefined;
  #seq = 0;
  readonly #jobs: (() => unknown)[] = [];
  #working: Promise<void> | undefined;
  #stopped = false;

  constructor(deps: PostReaderDeps) {
    this.#d = deps;
    this.#patience = new Patience(true, deps.now);
  }

  /** Subscriptions of the relay in use, those for older posts left out. */
  get open(): number {
    return this.#wires.size;
  }

  get openPages(): number {
    return [...this.#wires.values()].filter((w) => w.page?.id !== undefined).length;
  }

  /** People whom the relay has no room to be asked for. */
  get waiting(): number {
    return this.#full ? this.#people.size - this.#asked.size : 0;
  }

  // ---------------------------------------------------------------- who is wanted

  /** Whom a registration names now; without a list it is not read for here any more. */
  set(subId: string, own: string, list: AuthorList | undefined): void {
    const { store, relay, now } = this.#d;
    const before = this.#subs.get(subId);
    // A user is told nothing of what they post themselves.
    const names = new Map(Object.entries(list?.names ?? {}).filter(([pubkey]) => pubkey !== own));
    for (const pubkey of before?.names.keys() ?? []) {
      if (!names.has(pubkey)) {
        const by = this.#people.get(pubkey);
        by?.delete(subId);
        if (by?.size === 0) {
          this.#people.delete(pubkey);
          this.#asked.delete(pubkey);
        }
      }
    }
    this.#subs.delete(subId);
    if (names.size > 0) {
      const read = (conn: "anon" | "anon-b") => store.getCheckpoint(subId, relay, "post", conn);
      const start = before?.start ?? read("anon-b") ?? now();
      store.initCheckpoint(subId, relay, "post", "anon-b", start);
      const reg: Registration = {
        names,
        all: (list?.replies ?? list?.reposts ?? null) !== null,
        start,
        readTo: before?.readTo ?? read("anon") ?? start,
        failed: before?.failed ?? false,
      };
      this.#subs.set(subId, reg);
      for (const [pubkey, added] of names) {
        this.#people.set(pubkey, (this.#people.get(pubkey) ?? new Set()).add(subId));
        const missed = !before?.names.has(pubkey) && this.#since(reg, added) < now();
        if (missed || (reg.all && this.#asked.get(pubkey)?.all === false)) {
          // Asked anew: what an open question has brought already was not for this registration.
          this.#asked.delete(pubkey);
        }
      }
    }
    this.#schedule();
  }

  /** The earliest time of a post by somebody who was named at `added` that a registration may still want. */
  #since({ start, readTo }: Registration, added: number): number {
    const { now, marginSeconds: M, seenRetentionSeconds: R } = this.#d;
    return Math.max(added, start, readTo - M, now() - R + M);
  }

  #entry = (pubkey: string): PlanEntry<string> => {
    let since = Number.POSITIVE_INFINITY;
    let all = false;
    for (const id of this.#people.get(pubkey) ?? []) {
      const reg = this.#subs.get(id) as Registration;
      since = Math.min(since, this.#since(reg, reg.names.get(pubkey) as number));
      all ||= reg.all;
    }
    return { ref: pubkey, pubkey, kinds: all ? ALL_POST_KINDS : POST_KINDS, since };
  };

  // ---------------------------------------------------------------- questions

  #schedule(): void {
    if (this.#timer === undefined && !this.#stopped) {
      this.#timer = setTimeout(() => this.#plan(), this.#d.batchWindowMs);
      this.#timer.unref();
    }
  }

  /** The people an open REQ is there for. */
  #live(w: Wire): string[] {
    const all = w.filters.flatMap((f) => [...f.pubkeys]);
    return all.filter((pubkey) => this.#asked.get(pubkey)?.wire === w);
  }

  #room(): number {
    const { wires, until } = this.#cap;
    return Math.max(0, Math.min(this.#d.room(), this.#d.now() < until ? wires : this.#d.room()));
  }

  /**
   * Asks for whoever is not asked for yet, beside the open REQs if there is room, or else all in as few
   * REQs as possible. Who is asked for keeps their place; the others wait.
   */
  #plan(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#stopped || !this.#d.mayAsk() || this.#patience.waits) {
      return;
    }
    const now = this.#d.now();
    for (const w of [...this.#wires.values()]) {
      const live = this.#live(w);
      if (live.length === 0) {
        this.#close(w);
      } else if (this.#asksTooMuch(w, live)) {
        w.leftAt ??= now;
      }
    }
    const open = [...this.#wires.values()];
    const old = open.filter((w) => w.leftAt !== undefined && now - w.leftAt >= NAMED_AFTER_LEAVING);
    const waiting = [...this.#people.keys()].filter((pubkey) => !this.#asked.has(pubkey));
    const room = this.#room();
    if (waiting.length > 0 || old.length > 0 || open.length > room) {
      const more = this.#pack([...waiting, ...old.flatMap((w) => this.#live(w))].map(this.#entry));
      const least = this.#pack([...this.#people.keys()].map(this.#entry)).length;
      const kept = open.length - old.length;
      if (kept + more.length <= Math.min(room, least + LOOSE)) {
        this.#send(old, more);
      } else {
        const here = [...this.#asked.keys()].map(this.#entry);
        const rest = waiting.map(this.#entry);
        let plan = place(here, rest, room, this.#pack);
        if (plan.placed < 0) {
          // There is less room than there was.
          plan = place([], [...here, ...rest], room, this.#pack);
        } else if (plan.placed === 0 && old.length === 0) {
          this.#noteFull();
          return;
        }
        this.#send(open, plan.wires);
      }
    }
    this.#noteFull();
  }

  #noteFull(): void {
    const full = this.#people.size > this.#asked.size;
    if (full !== this.#full) {
      this.#full = full;
      this.#d.logger.info(full ? "no room for all new posts" : "room for all new posts again", {
        relay: this.#d.label,
        count: this.waiting,
      });
    }
  }

  #asksTooMuch(w: Wire, live: readonly string[]): boolean {
    const names = w.filters.reduce((n, f) => n + f.pubkeys.size, 0);
    return (
      names > live.length ||
      live.some(
        (pubkey) => this.#asked.get(pubkey)?.all && this.#entry(pubkey).kinds === POST_KINDS,
      )
    );
  }

  #pack = (people: readonly PlanEntry<string>[]): PackedWire<string>[] => {
    const lim = this.#d.limits();
    const maxFilters = Math.min(MAX_FILTERS, lim.maxFilters);
    return pack(people, {
      maxPubkeysPerFilter: this.#d.maxPubkeysPerFilter,
      maxFilters,
      maxMessageLength: lim.maxMessageLength - AUTHORS_BYTES * maxFilters,
      spareBytesPerFilter: PAGE_BYTES,
      idFor: (i) => `po:${this.#seq + i + 1}`,
    });
  };

  #filters(w: Pick<Wire, "filters">, until: (number | undefined)[] = []) {
    return w.filters.map(({ kinds, pubkeys, since }, i) => ({
      kinds,
      authors: [...pubkeys],
      since,
      ...(until[i] === undefined ? {} : { until: until[i] }),
    }));
  }

  /** Closes first, so that there are never more questions than the relay takes. */
  #send(old: readonly Wire[], plan: readonly PackedWire<string>[]): void {
    for (const w of old) {
      this.#close(w);
    }
    for (const { id, filters } of plan) {
      const wire: Wire = {
        id,
        sentAt: this.#d.now(),
        filters: filters.map((f) => ({ ...f, pubkeys: new Set(f.pubkeys) })),
        tally: newTally(filters.length),
        eose: false,
        page: undefined,
        covered: false,
        leftAt: undefined,
        timer: undefined,
      };
      if (!this.#d.req(id, this.#filters(wire))) {
        break;
      }
      this.#seq++;
      this.#wires.set(id, wire);
      for (const { kinds, pubkeys } of wire.filters) {
        for (const pubkey of pubkeys) {
          this.#asked.set(pubkey, { wire, all: kinds.length > POST_KINDS.length });
        }
      }
      this.#d.limitTime(wire, () => this.#failed(wire, NO_ANSWER));
    }
  }

  /** `closed`: the relay did it. */
  #close(w: Wire, closed?: string): void {
    for (const pubkey of this.#live(w)) {
      this.#asked.delete(pubkey);
    }
    this.#wires.delete(w.id);
    clearTimeout(w.timer);
    clearTimeout(w.page?.timer);
    for (const id of [w.id, w.page?.id]) {
      if (id !== undefined && id !== closed) {
        this.#d.close(id);
      }
    }
  }

  #failed(w: Wire, why: GroupState, closed?: string): void {
    this.#close(w, closed);
    this.#patience.refused(why);
  }

  /** What is addressed to the users needs the room: not more than `n` REQs may stay. */
  makeRoom(n: number): void {
    const open = [...this.#wires.values()].sort(
      (a, b) => this.#live(b).length - this.#live(a).length,
    );
    for (const w of open.slice(Math.max(0, n))) {
      this.#close(w);
      this.#schedule();
    }
  }

  /** The relay takes fewer questions than there are. True if one of these could be given up for it. */
  giveWay(): boolean {
    if (this.#wires.size === 0) {
      return false;
    }
    this.#cap = { wires: this.#wires.size - 1, until: this.#d.now() + FEWER };
    this.makeRoom(this.#cap.wires);
    return true;
  }

  /**
   * The relay refused something and did not say what. True if one of these questions is without an
   * answer: then they are taken to be meant, and wait. If it was another, the relay will say so again.
   */
  takeRefusal(): boolean {
    const open = [...this.#wires.values()].filter((w) => !w.eose || w.page?.id !== undefined);
    for (const w of open) {
      this.#failed(w, REFUSED);
    }
    return open.length > 0;
  }

  /** Now and then, and when the relay may be asked again. */
  look(): void {
    for (const reg of this.#subs.values()) {
      if (reg.failed) {
        reg.failed = false;
        for (const pubkey of reg.names.keys()) {
          this.#asked.delete(pubkey);
        }
      }
    }
    this.askOn();
    this.#plan();
  }

  disconnected(): void {
    const unanswered = [...this.#wires.values()].some((w) => !w.eose);
    for (const w of this.#wires.values()) {
      clearTimeout(w.timer);
      clearTimeout(w.page?.timer);
    }
    this.#wires.clear();
    this.#asked.clear();
    if (!this.#d.outside) {
      this.#patience = new Patience(true, this.#d.now);
    } else if (unanswered && !this.#stopped) {
      // It may have hung up because of the question. Asked at once on each new connection, it would
      // end them all, and with them what is read for its users.
      this.#patience.refused(NO_ANSWER, AFTER_HANGING_UP);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.disconnected();
    // Asked for again after the next start: no checkpoint has gone past them.
    this.#jobs.length = 0;
    await this.#working;
  }

  // ---------------------------------------------------------------- answers

  static owns(id: string): boolean {
    return id.startsWith("po:") || id.startsWith("pp:");
  }

  #wireOf(id: string): Wire | undefined {
    return this.#wires.get(id) ?? [...this.#wires.values()].find((w) => w.page?.id === id);
  }

  /** Whether an open question asked for an event like this, whatever its signature is worth. */
  asksFor(id: string, raw: unknown): boolean {
    return (
      isEventShape(raw) &&
      this.#wireOf(id)?.filters.some(
        (f) => f.kinds.includes(raw.kind) && raw.created_at >= f.since && f.pubkeys.has(raw.pubkey),
      ) === true
    );
  }

  /** An event that was asked for and is what its author signed. True if it was there before the question. */
  onEvent(id: string, event: NostrEvent): boolean {
    const w = this.#wireOf(id);
    const replay = w !== undefined && (!w.eose || id !== w.id);
    if (w && replay) {
      count(w.tally, w.filters, event, new Set([event.pubkey]));
    }
    const receivedAt = this.#d.now();
    this.#queue(() => this.#judge(event, receivedAt, replay));
    return replay && w !== undefined && event.created_at <= w.sentAt;
  }

  onEose(id: string): void {
    const w = this.#wireOf(id);
    if (!w || (id === w.id && w.eose)) {
      return;
    }
    this.#patience.answered();
    const { page } = w;
    if (page?.id === id) {
      clearTimeout(page.timer);
      page.id = undefined;
      this.#d.close(id);
    } else {
      clearTimeout(w.timer);
      w.eose = true;
    }
    const asked = page?.asked ?? 0;
    const cut = asked < MAX_PAGES && isCut(w.tally, this.#d.limits().truncationCap);
    const until = cut ? further(page?.until ?? [], w.tally) : undefined;
    // What five more answers did not reach is left: nobody is owed the posts of others.
    w.covered = until === undefined;
    w.page = until && { id: undefined, asked, until, timer: undefined };
    this.askOn();
  }

  /** Asks for the older posts that a relay left out of its answers, as far as there is room. */
  askOn(): void {
    for (const w of this.#wires.values()) {
      const { page } = w;
      if (!page || page.id !== undefined || !this.#d.mayAsk() || !this.#d.roomForPage()) {
        continue;
      }
      page.id = `pp:${++this.#seq}`;
      page.asked++;
      w.tally = newTally(w.filters.length);
      this.#d.req(page.id, this.#filters(w, page.until));
      this.#d.limitTime(page, () => this.#failed(w, NO_ANSWER));
    }
  }

  /** `tooMany`: the relay takes no more questions. */
  onClosed(id: string, message: string, tooMany: boolean): void {
    const w = this.#wireOf(id);
    if (!w) {
      return;
    }
    if (tooMany) {
      this.#close(w, id);
      this.#cap = { wires: this.#wires.size, until: this.#d.now() + FEWER };
      this.#schedule();
    } else if (message.startsWith("auth-required:")) {
      this.#close(w, id);
      this.#patience.closedToUs(SIGN_IN);
    } else {
      this.#failed(w, REFUSED, id);
    }
  }

  // ---------------------------------------------------------------- what comes

  #queue(job: () => unknown): void {
    this.#jobs.push(job);
    this.#working ??= this.#work();
  }

  async #work(): Promise<void> {
    for (let job = this.#jobs.shift(); job; job = this.#jobs.shift()) {
      try {
        await job();
      } catch (e) {
        this.#d.logger.error("new posts not worked off", { relay: this.#d.label, error: e });
      }
    }
    this.#working = undefined;
  }

  async #judge(event: NostrEvent, receivedAt: number, replay: boolean): Promise<void> {
    for (const id of [...(this.#people.get(event.pubkey) ?? [])]) {
      const reg = this.#subs.get(id);
      const sub = this.#d.subscription(id);
      const added = reg?.names.get(event.pubkey);
      if (this.#stopped) {
        return;
      }
      if (!reg || !sub || added === undefined || event.created_at < this.#since(reg, added)) {
        continue;
      }
      try {
        await this.#d.intake.process(
          {
            sub,
            relay: this.#d.relay,
            group: "post",
            conn: "anon",
            // Only `readUpTo` moves the checkpoint on: somebody else's posts may still wait here.
            primary: false,
            phase: replay ? "catchup" : "live",
            checkpoint: reg.readTo,
            receivedAt,
          },
          event,
        );
      } catch (e) {
        const now = this.#subs.get(id);
        if (now) {
          now.failed = true;
        }
        this.#d.logger.error("event processing failed", { sub: id, error: e });
      }
    }
  }

  /** The relay answered a question asked at `at`: whoever had caught up by then has everything until then. */
  readUpTo(at: number): void {
    const due = [...this.#subs].filter(([, { names }]) =>
      [...names.keys()].every((pubkey) => {
        const wire = this.#asked.get(pubkey)?.wire;
        return wire?.covered && wire.sentAt <= at;
      }),
    );
    // After what has come before the answer.
    this.#queue(() => {
      const read = due.filter(
        ([id, reg]) => this.#subs.get(id) === reg && !reg.failed && reg.readTo < at,
      );
      this.#d.store.advanceCheckpoints(
        this.#d.relay,
        read.map(([subId]) => ({ subId, grp: "post", conn: "anon", ts: at })),
      );
      for (const [, reg] of read) {
        reg.readTo = at;
      }
    });
  }

  /** How the relay is read for a registration, as long as there is a connection. */
  state(subId: string): GroupState {
    const reg = this.#subs.get(subId);
    const wires = [...(reg?.names.keys() ?? [])].map((pubkey) => this.#asked.get(pubkey)?.wire);
    if (wires.includes(undefined)) {
      if (this.#patience.waits) {
        return this.#patience.state;
      }
      return this.#full ? NO_ROOM : says("connected");
    }
    return says(wires.every((w) => w?.covered) && !reg?.failed ? "caught-up" : "subscribed");
  }
}
