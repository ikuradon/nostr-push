/**
 * The relays that are read, and for whom (GUIDE §1.14): the attached ones, always open, and with
 * `WATCH_EXTERNAL` one anonymous connection for each outside relay that a registration wants.
 * Those are opened for the first one who wants them and closed some time after the last, are
 * bounded in all, and begin in turns after a start. One that refuses or is silent is left alone for
 * longer and longer (`patience.ts`), and names nobody has heard of come in a few at a time.
 */
import type { FilterGroup, NostrEvent } from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { Store, SubscriptionRow } from "../db.ts";
import type { Logger } from "../log.ts";
import type { Doors } from "./doors.ts";
import { Patience } from "./patience.ts";
import { type LeftOut, type Watched, type WatchedRelays, watchedRelays } from "./sources.ts";
import { type GroupState, type Outside, RelayWatcher, type WatcherDeps } from "./watcher.ts";

/** Relays that catch up at once after a start. */
const TURNS = 20;
/** So long a relay has its turn at most, and a dropped relay is read on (seconds). */
const TURN_SECONDS = 60;
const TICK_MS = 250;

const HOUR = 3600;
/** Relays without a place whose refusals and failures are remembered. */
const MAX_REMEMBERED = 5000;

const NO_PLACE = "this server watches enough relays";
const NEW_NAME = "this server tries only a few new relays an hour, and this one has to wait";

/** An outside relay that somebody wants, or wanted lately. */
interface Place {
  url: string;
  fallback: boolean;
  /** Registrations that want it, and what. */
  wanted: Map<string, readonly FilterGroup[]>;
  patience: Patience;
  /** Those whose new list dropped it, and until when it is read for them at most. */
  leaving: Map<string, number>;
  /** Absent while it waits for a place or its turn. */
  watcher: RelayWatcher | undefined;
  /** When its turn began; `undefined` once it is over. */
  turn: number | undefined;
  /** Since when nobody wants it. */
  idle: number | undefined;
}

/** One relay of a registration, for its diagnostics. */
export interface RelayState extends Watched {
  url: string;
  attached: boolean;
  states: Partial<Record<FilterGroup, GroupState>>;
}

export interface WatchSetDeps extends Omit<WatcherDeps, "onList"> {
  doors: Doors;
}

export class WatchSet {
  /** In the order of the configuration. */
  readonly attached: RelayWatcher[];
  readonly #d: WatchSetDeps;
  readonly #config: GatewayConfig;
  readonly #store: Store;
  readonly #logger: Logger;
  readonly #places = new Map<string, Place>();
  readonly #subs = new Map<string, { sub: SubscriptionRow; relays: WatchedRelays }>();
  /** Also of relays that nobody wants now: they may be wanted again in a minute. */
  readonly #patience = new Map<string, Patience>();
  /** Outside relays that answered before the last start. */
  #known = new Set<string>();
  /** When names that never answered were tried for the first time, in the last hour. */
  #strangers: number[] = [];
  #tick: NodeJS.Timeout | undefined;
  #running = false;
  /** Relays without a place when it was last logged. */
  #without = 0;

  constructor(deps: WatchSetDeps) {
    this.#d = deps;
    this.#config = deps.config;
    this.#store = deps.store;
    this.#logger = deps.logger;
    this.attached = deps.config.attachedRelays.map((url) => this.#make(url));
    if (deps.config.watchExternal) {
      this.#known = new Set(deps.store.answeredRelays());
    }
  }

  #make(url: string, outside?: Outside): RelayWatcher {
    return new RelayWatcher(url, { ...this.#d, onList: (id) => this.listChanged(id) }, outside);
  }

  #patienceWith(url: string): Patience {
    let patience = this.#patience.get(url);
    if (!patience) {
      const known = this.#config.fallbackRelays.includes(url) || this.#known.has(url);
      patience = new Patience(known, this.#d.now);
      this.#patience.set(url, patience);
      if (this.#patience.size > MAX_REMEMBERED) {
        for (const [other, p] of this.#patience) {
          if (!p.waits && !this.#places.has(other)) {
            this.#patience.delete(other);
          }
        }
      }
    }
    return patience;
  }

  /** The outside relays that are connected, or try to be. */
  get outside(): RelayWatcher[] {
    return [...this.#places.values()].flatMap((p) => p.watcher ?? []);
  }

  start(): void {
    this.#running = true;
    for (const w of this.attached) {
      w.start();
    }
    if (this.#config.watchExternal) {
      this.#settle();
      this.#tick = setInterval(() => this.#settle(), TICK_MS);
      this.#tick.unref();
    }
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearInterval(this.#tick);
    await Promise.all([...this.attached, ...this.outside].map((w) => w.stop()));
  }

  /** The registrations that are watched anywhere. */
  subscriptionIds(): string[] {
    return [...this.#subs.keys()];
  }

  /** A registration came, changed or is active again. */
  set(sub: SubscriptionRow): void {
    this.#set(sub, false);
  }

  /** A list of a registration changed: it may name other relays. */
  listChanged(id: string): void {
    const sub = this.#subs.has(id) ? this.#store.getSubscription(id) : undefined;
    if (sub && this.#config.watchExternal) {
      this.#set(sub, true);
    }
  }

  /** Its lease, token or endpoint changed: the relays need not know. */
  refresh(sub: SubscriptionRow): void {
    const known = this.#subs.get(sub.id);
    if (known) {
      known.sub = sub;
      for (const w of [...this.attached, ...this.outside]) {
        w.refreshSubscription(sub);
      }
    }
  }

  /** It is gone or deleted. Its checkpoints stay as long as its row, for the case that it revives. */
  remove(id: string): void {
    this.#subs.delete(id);
    for (const w of this.attached) {
      w.removeSubscription(id);
    }
    for (const p of this.#places.values()) {
      this.#leave(p, id);
    }
  }

  #lists(id: string): (kind: number) => NostrEvent | undefined {
    return (kind) => this.#store.getList(id, kind);
  }

  #set(sub: SubscriptionRow, listOnly: boolean): void {
    if (sub.status !== "active") {
      this.remove(sub.id);
      return;
    }
    const relays = watchedRelays(sub, this.#lists(sub.id), this.#config);
    const before = this.#subs.get(sub.id)?.relays;
    this.#subs.set(sub.id, { sub, relays });
    const groupsAt = (r: WatchedRelays | undefined, url: string) => r?.watch.get(url)?.groups ?? [];
    for (const w of this.attached) {
      const groups = groupsAt(relays, w.url);
      if (!listOnly || groups.join() !== groupsAt(before, w.url).join()) {
        w.setSubscription(sub, groups);
      }
    }
    if (!this.#config.watchExternal) {
      return;
    }
    const now = this.#d.now();
    for (const p of this.#places.values()) {
      if (p.wanted.has(sub.id) && !relays.watch.has(p.url)) {
        // The new relays come first. What the client turned off ends at once.
        if (listOnly && p.watcher?.hasSubscription(sub.id)) {
          p.wanted.delete(sub.id);
          p.leaving.set(sub.id, now + TURN_SECONDS);
        } else {
          this.#leave(p, sub.id);
        }
      } else if (!listOnly && p.leaving.has(sub.id)) {
        this.#leave(p, sub.id);
      }
    }
    for (const [url, { groups }] of relays.watch) {
      if (this.attached.some((w) => w.url === url)) {
        continue;
      }
      const p = this.#places.get(url) ?? {
        url,
        fallback: this.#config.fallbackRelays.includes(url),
        patience: this.#patienceWith(url),
        wanted: new Map(),
        leaving: new Map(),
        watcher: undefined,
        turn: undefined,
        idle: undefined,
      };
      this.#places.set(url, p);
      p.idle = undefined;
      p.leaving.delete(sub.id);
      p.wanted.set(sub.id, groups);
      for (const g of groups) {
        // From now on: a connection takes a moment, and a place may take days.
        this.#store.initCheckpoint(sub.id, url, g, "anon-b", now);
      }
      p.watcher?.setSubscription(sub, groups);
    }
    // Wanted again one day, a relay begins anew. This also ends what a stop cut short.
    this.#store.keepCheckpoints(sub.id, [
      ...this.#config.attachedRelays,
      ...relays.watch.keys(),
      ...[...this.#places.values()].filter((p) => p.leaving.has(sub.id)).map((p) => p.url),
    ]);
    this.#settle();
  }

  #leave(p: Place, id: string): void {
    p.wanted.delete(id);
    p.leaving.delete(id);
    p.watcher?.removeSubscription(id);
  }

  /** Ends what is over, and gives places and turns to those who wait. */
  #settle(): void {
    if (!this.#running) {
      return;
    }
    const now = this.#d.now();
    const { maxExternalRelays: max, timing } = this.#config;
    let open = 0;
    let turns = 0;
    /** Fallback relays keep their places also while nobody asks for them. */
    let kept = this.#config.fallbackRelays.filter(
      (url) => !this.#config.attachedRelays.includes(url),
    ).length;
    const waiting: Place[] = [];
    const idle: Place[] = [];
    for (const p of this.#places.values()) {
      for (const [id, until] of p.leaving) {
        if (now >= until || this.#covered(id)) {
          this.#leave(p, id);
          this.#store.keepCheckpoints(id, this.#wantedBy(id));
        }
      }
      if (p.wanted.size + p.leaving.size === 0) {
        p.idle ??= now;
        if (!p.watcher || now - p.idle >= timing.outsideLingerSeconds) {
          this.#close(p);
          continue;
        }
        if (!p.fallback) {
          idle.push(p);
        }
      }
      if (p.watcher && p.patience.rests && !p.watcher.anon.ready) {
        // Tomorrow at the earliest: somebody else can have the place.
        void p.watcher.stop();
        p.watcher = undefined;
        p.turn = undefined;
      }
      if (!p.watcher) {
        if (!p.patience.waits) {
          waiting.push(p);
        }
        continue;
      }
      p.watcher.look();
      open++;
      kept -= p.fallback ? 1 : 0;
      if (p.turn !== undefined && (p.watcher.settled || now - p.turn >= TURN_SECONDS)) {
        p.turn = undefined;
      }
      turns += p.turn === undefined ? 0 : 1;
    }
    waiting.sort(
      (a, b) => Number(b.fallback) - Number(a.fallback) || b.wanted.size - a.wanted.size,
    );
    let without = 0;
    this.#strangers = this.#strangers.filter((at) => now - at < HOUR);
    for (const p of waiting) {
      if (this.#hasToWait(p.patience)) {
        continue;
      }
      if (!p.fallback && open + kept >= max) {
        const last = idle.pop();
        if (!last) {
          without++;
          continue;
        }
        this.#close(last);
        open--;
      }
      if (turns < TURNS) {
        this.#open(p, now);
        open++;
        turns++;
        kept -= p.fallback ? 1 : 0;
      }
    }
    if (without !== this.#without) {
      this.#without = without;
      this.#logger.warn("outside relays wait for a place (MAX_EXTERNAL_RELAYS)", {
        count: without,
      });
    }
  }

  /** Whether every relay a registration wants reads for it. */
  #covered(id: string): boolean {
    const relays = this.#subs.get(id)?.relays.watch.keys() ?? [];
    return [...relays].every((url) => {
      const w = this.#watcher(url);
      return w?.covers(id) ?? false;
    });
  }

  #wantedBy(id: string): string[] {
    return [...this.#config.attachedRelays, ...(this.#subs.get(id)?.relays.watch.keys() ?? [])];
  }

  #watcher(url: string): RelayWatcher | undefined {
    return this.attached.find((w) => w.url === url) ?? this.#places.get(url)?.watcher;
  }

  /** Whether it is a name nobody has heard of, and enough of those were tried lately. */
  #hasToWait({ known, tried }: Patience): boolean {
    return !known && !tried && this.#strangers.length >= this.#config.guest.newRelaysPerHour;
  }

  #open(p: Place, now: number): void {
    const { fallback, patience } = p;
    if (!patience.known && !patience.tried) {
      this.#strangers.push(now);
    }
    patience.tried = true;
    const w = this.#make(p.url, { fallback, patience, doors: this.#d.doors });
    p.watcher = w;
    p.turn = now;
    for (const [id, groups] of p.wanted) {
      const known = this.#subs.get(id);
      if (known) {
        w.setSubscription(known.sub, groups);
      }
    }
    w.start();
  }

  #close(p: Place): void {
    this.#places.delete(p.url);
    if (p.patience.untroubled && p.patience.known) {
      this.#patience.delete(p.url);
      this.#known.add(p.url);
    }
    void p.watcher?.stop();
  }

  /** The relays of a registration and how they are, those it is not watched on included. */
  states(sub: SubscriptionRow): RelayState[] {
    const { watch, leftOut } =
      this.#subs.get(sub.id)?.relays ?? watchedRelays(sub, this.#lists(sub.id), this.#config);
    const state = (groups: readonly FilterGroup[], s: GroupState): RelayState["states"] =>
      Object.fromEntries(groups.map((g) => [g, s]));
    const out = [...watch].map(([url, w]): RelayState => {
      const attached = this.#config.attachedRelays.includes(url);
      const watcher = this.#watcher(url);
      const none =
        !attached && this.#subs.has(sub.id) && !watcher
          ? this.#whyNot(url)
          : { state: "disconnected", message: null };
      const own = this.#subs.has(sub.id) ? watcher?.groupStates(sub) : undefined;
      return { url, attached, ...w, states: { ...state(w.groups, none), ...own } };
    });
    const left = (l: LeftOut) => state(l.groups, { state: "not-covered", message: l.message });
    for (const [url, l] of leftOut) {
      const read = out.find((r) => r.url === url);
      if (read) {
        read.states = { ...left(l), ...read.states };
      } else {
        out.push({ url, attached: false, ...l, states: left(l) });
      }
    }
    return out;
  }

  /** Why nothing reads an outside relay: it is left alone, needs a place, or waits for its turn. */
  #whyNot(url: string): GroupState {
    const patience = this.#patience.get(url);
    if (patience?.waits) {
      return patience.state;
    }
    const message =
      patience && this.#hasToWait(patience) ? NEW_NAME : this.#full(url) ? NO_PLACE : undefined;
    return message ? { state: "not-covered", message } : { state: "disconnected", message: null };
  }

  /** Whether an outside relay cannot be opened now, because there are enough. */
  #full(url: string): boolean {
    const { fallbackRelays, attachedRelays, maxExternalRelays } = this.#config;
    if (fallbackRelays.includes(url)) {
      return false;
    }
    const kept = fallbackRelays.filter(
      (f) => !attachedRelays.includes(f) && !this.#places.get(f)?.watcher,
    );
    return this.outside.length + kept.length >= maxExternalRelays;
  }

  /** Outside relays by what they do, for the metrics and the health answer. */
  counts(): Record<
    "caught_up" | "catching_up" | "disconnected" | "left_alone" | "waiting",
    number
  > {
    const n = { caught_up: 0, catching_up: 0, disconnected: 0, left_alone: 0, waiting: 0 };
    for (const { watcher: w, patience } of this.#places.values()) {
      if (w?.anon.ready) {
        n[w.settled ? "caught_up" : "catching_up"]++;
      } else if (patience.waits && patience.state.state !== "disconnected") {
        n.left_alone++;
      } else {
        n[w ? "disconnected" : "waiting"]++;
      }
    }
    return n;
  }
}
