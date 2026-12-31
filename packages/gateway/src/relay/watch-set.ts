/**
 * The relays that are read, and for whom (GUIDE §1.14): the attached ones, always open, and with
 * `WATCH_EXTERNAL` one anonymous connection for each outside relay that a registration wants.
 * Those are opened for the first one who wants them and closed some time after the last, are
 * bounded in all, and begin in turns after a start. One that refuses or is silent is left alone for
 * longer and longer (`patience.ts`), and names nobody has heard of come in a few at a time.
 *
 * A personal gateway (GUIDE §1.15) has a second kind of place: one connection for one person and one
 * relay, signed in as them. Messages are read there, and posts where the relay does not show them to
 * everybody. It is there as long as the person's settings and their signer are, and not a moment longer.
 *
 * Nothing here is opened or kept for the posts of people whom somebody named (`post`, GUIDE §1.16): these
 * are read on the anonymous connections that are there for something else.
 */
import type { FilterGroup, NostrEvent } from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { ConnRole, Store, SubscriptionRow } from "../db.ts";
import type { Logger } from "../log.ts";
import type { Doors } from "./doors.ts";
import { Patience } from "./patience.ts";
import type { SignIns } from "./sign-in.ts";
import {
  type Group,
  isFilterGroup,
  type LeftOut,
  type Watched,
  type WatchedRelays,
  watchedRelays,
} from "./sources.ts";
import {
  A_MOMENT,
  type GroupState,
  type Outside,
  type Person,
  RelayWatcher,
  type WatcherDeps,
} from "./watcher.ts";

/** Relays that catch up at once after a start. */
const TURNS = 20;
/** So long a relay has its turn at most, and a dropped relay is read on (seconds). */
const TURN_SECONDS = 60;
const TICK_MS = 250;

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Relays without a place whose refusals and failures are remembered. */
const MAX_REMEMBERED = 5000;

const NO_PLACE = "this server watches enough relays";
const NEW_NAME = "this server tries only a few new relays an hour, and this one has to wait";
const NOT_FOR_POSTS: GroupState = {
  state: "not-covered",
  message: "new posts are read only where this server is connected for something else",
};

/** A connection to an outside relay that a registration wants, and what for. */
interface Wish {
  url: string;
  /** Signed in as them; absent: the anonymous connection that everybody shares. */
  person: string | undefined;
  groups: readonly Group[];
}

/** A person's connection to a relay is another place than the anonymous one. */
const placeOf = ({ url, person }: Pick<Wish, "url" | "person">): string =>
  person === undefined ? url : `${url} ${person}`;

/** An outside relay that somebody wants, or wanted lately. */
interface Place {
  key: string;
  url: string;
  person: string | undefined;
  fallback: boolean;
  /** Registrations that want it, and what. */
  wanted: Map<string, readonly Group[]>;
  /** Those that have only posts of others read here, as long as it is open for somebody else. */
  along: Set<string>;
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
  states: Partial<Record<Group, GroupState>>;
}

export interface WatchSetDeps extends Omit<WatcherDeps, "onList" | "owed"> {
  doors: Doors;
  /** Who can be signed in as. */
  signIns: SignIns;
}

interface Known {
  sub: SubscriptionRow;
  relays: WatchedRelays;
  wishes: readonly Wish[];
}

export class WatchSet {
  /** In the order of the configuration. */
  readonly attached: RelayWatcher[];
  readonly #d: WatchSetDeps;
  readonly #config: GatewayConfig;
  readonly #store: Store;
  readonly #logger: Logger;
  readonly #places = new Map<string, Place>();
  readonly #subs = new Map<string, Known>();
  /** Also of relays that nobody wants now: they may be wanted again in a minute. */
  readonly #patience = new Map<string, Patience>();
  /** Outside relays that answered before the last start. */
  #known = new Set<string>();
  /** Outside relays that want a sign-in before they show posts, or all of them. */
  readonly #askedFor = new Set<string>();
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
    if (deps.config.owner !== undefined) {
      // Found out before the last start: nobody has to be refused again for it.
      this.#askedFor = new Set(deps.store.signedInRelays());
    }
    deps.signIns.onChange = (pubkey) => this.#signerChanged(pubkey);
  }

  #make(url: string, outside?: Outside): RelayWatcher {
    const onList = (id: string) => this.listChanged(id);
    const owed = (id: string) => this.#owed(id, url);
    return new RelayWatcher(url, { ...this.#d, onList, owed }, outside);
  }

  #patienceWith({ url, person }: Wish): Patience {
    const key = placeOf({ url, person });
    let patience = this.#patience.get(key);
    if (!patience) {
      const known =
        this.#config.fallbackRelays.includes(url) ||
        this.#known.has(url) ||
        // Somebody who signs in now where they were read without it: it is the same relay.
        this.#patience.get(url)?.known === true;
      patience = new Patience(known, this.#d.now);
      this.#patience.set(key, patience);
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
    const { owner } = this.#config;
    if (owner !== undefined) {
      // The key file was taken out, or the pairing deleted while nothing ran.
      this.#forgetSignIns(owner);
    }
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

  /** A registration named other people for `post`. */
  authorsChanged(id: string): void {
    for (const w of [...this.attached, ...this.outside]) {
      w.authorsChanged(id);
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

  /**
   * The connections a registration is read on at outside relays. What everybody may read stays on the
   * anonymous one, where the relay's answer also says that everybody may. Signed in as the person are
   * their messages, and posts at relays that asked for it. A fallback relay is the operator's choice and
   * not the person's: nobody signs in there. Posts of others are read without a sign-in, and are no
   * reason to open a relay.
   */
  #wishes({ pubkey }: SubscriptionRow, { watch }: WatchedRelays): Wish[] {
    const signer = this.#d.signIns.has(pubkey);
    return [...watch]
      .filter(([url]) => !this.#config.attachedRelays.includes(url))
      .flatMap(([url, { groups, sources }]) => {
        const chosen = sources.some((s) => s === "nip65_read" || s === "extra");
        const signedIn = groups.filter(
          (g) => signer && (g === "dm" || (g === "public" && chosen && this.#askedFor.has(url))),
        );
        const open = groups.filter((g) => g === "public" || (g === "dm" && !signer));
        const posts = groups.filter((g) => open.length > 0 && g === "post");
        return [
          { url, person: undefined, groups: [...open, ...posts] },
          { url, person: pubkey, groups: signedIn },
        ].filter((w) => w.groups.length > 0);
      });
  }

  /** A signer came, changed or went: what was signed in with the one before ends at once. */
  #signerChanged(pubkey: string): void {
    for (const p of [...this.#places.values()]) {
      if (p.person === pubkey) {
        this.#close(p);
        this.#patience.delete(p.key);
      }
    }
    this.#store.tx(() => {
      for (const { sub } of [...this.#subs.values()]) {
        if (sub.pubkey === pubkey) {
          this.#set(sub, false);
        }
      }
      this.#forgetSignIns(pubkey);
    });
  }

  /**
   * Without a signer nothing says any more until when somebody was read as them. Those who are watched have
   * been seen to (`#dropSides`): this is for registrations that rest, and for what was turned off meanwhile.
   */
  #forgetSignIns(pubkey: string): void {
    if (!this.#d.signIns.has(pubkey)) {
      this.#store.dropSignedIn(pubkey, this.#config.attachedRelays);
    }
  }

  /**
   * An outside relay wants a sign-in before it shows posts to anybody, or all of them. True if somebody
   * signs in there now or in a moment.
   */
  #signInWanted(url: string): boolean {
    const { owner } = this.#config;
    if (owner === undefined) {
      return false;
    }
    const wants = () =>
      [...this.#subs.values()].filter(({ sub, relays }) =>
        this.#wishes(sub, relays).some(
          (w) => w.url === url && w.person !== undefined && w.groups.includes("public"),
        ),
      );
    if (!this.#askedFor.has(url)) {
      this.#askedFor.add(url);
      // Not from inside of a relay's message, which is still being worked off.
      queueMicrotask(() => {
        for (const { sub } of wants()) {
          this.#set(sub, true);
        }
      });
    }
    return wants().length > 0;
  }

  #set(sub: SubscriptionRow, listOnly: boolean): void {
    if (sub.status !== "active") {
      this.remove(sub.id);
      return;
    }
    const relays = watchedRelays(sub, this.#lists(sub.id), this.#config);
    const before = this.#subs.get(sub.id)?.relays;
    const wishes = this.#wishes(sub, relays);
    this.#subs.set(sub.id, { sub, relays, wishes });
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
    if (this.#config.owner !== undefined) {
      // Before anybody leaves: whether a relay is being read tells how far it was.
      this.#dropSides(sub.id, relays, wishes);
    }
    const wanted = new Set(wishes.map(placeOf));
    for (const p of this.#places.values()) {
      if (p.wanted.has(sub.id) && !wanted.has(p.key)) {
        // The new relays come first. What the client turned off ends at once, and so does a sign-in.
        if (listOnly && p.person === undefined && p.watcher?.hasSubscription(sub.id)) {
          p.wanted.delete(sub.id);
          p.leaving.set(sub.id, now + TURN_SECONDS);
        } else {
          this.#leave(p, sub.id);
        }
      } else if (!listOnly && p.leaving.has(sub.id)) {
        this.#leave(p, sub.id);
      }
    }
    for (const wish of wishes) {
      const { url, person, groups } = wish;
      const key = placeOf(wish);
      const p = this.#places.get(key) ?? {
        key,
        url,
        person,
        fallback: person === undefined && this.#config.fallbackRelays.includes(url),
        patience: this.#patienceWith(wish),
        wanted: new Map(),
        along: new Set(),
        leaving: new Map(),
        watcher: undefined,
        turn: undefined,
        idle: undefined,
      };
      this.#places.set(key, p);
      p.idle = undefined;
      p.leaving.delete(sub.id);
      p.along.delete(sub.id);
      p.wanted.set(sub.id, groups);
      for (const g of groups.filter(isFilterGroup)) {
        // From now on: a connection takes a moment, and a place may take days.
        this.#store.initCheckpoint(sub.id, url, g, ...this.#from(sub.id, wish, g, now));
      }
      p.watcher?.setSubscription(sub, groups);
    }
    for (const p of this.#places.values()) {
      this.#bringAlong(p, { sub, relays });
    }
    // Wanted again one day, a relay begins anew. This also ends what a stop cut short.
    this.#store.keepCheckpoints(sub.id, [
      ...this.#config.attachedRelays,
      ...relays.watch.keys(),
      ...[...this.#places.values()].filter((p) => p.leaving.has(sub.id)).map((p) => p.url),
    ]);
    this.#settle();
  }

  /** Has the posts of others read for a registration at a relay that is there for somebody else. */
  #bringAlong(p: Place, { sub, relays }: Pick<Known, "sub" | "relays">): void {
    if (p.person !== undefined || p.wanted.has(sub.id) || p.leaving.has(sub.id)) {
      return;
    }
    if (relays.watch.get(p.url)?.groups.includes("post")) {
      p.along.add(sub.id);
      p.watcher?.setSubscription(sub, ["post"]);
    } else if (p.along.has(sub.id)) {
      this.#leave(p, sub.id);
    }
  }

  /**
   * From when on a registration is read at a place. A sign-in for posts goes on where the anonymous
   * connection was refused: what came since is still to be told.
   */
  #from(
    id: string,
    { url, person }: Wish,
    g: FilterGroup,
    now: number,
  ): ["anon-b" | "priv-b", number] {
    if (person === undefined) {
      return ["anon-b", now];
    }
    const open = (conn: "anon" | "anon-b") =>
      g === "public" ? this.#store.getCheckpoint(id, url, g, conn) : undefined;
    return ["priv-b", open("anon") ?? open("anon-b") ?? now];
  }

  /**
   * How far a relay was read as the person, or for their messages without a sign-in, says nothing any
   * more once it is read the other way, but for what it shows without a sign-in: that is read both ways.
   */
  #dropSides(id: string, { watch }: WatchedRelays, wishes: readonly Wish[]): void {
    for (const [url, { groups }] of watch) {
      const read = this.#config.attachedRelays.includes(url) ? [] : groups;
      for (const g of read.filter(isFilterGroup)) {
        const here = wishes.filter((w) => w.url === url && w.groups.includes(g));
        const readTo = (conn: ConnRole) => this.#store.getCheckpoint(id, url, g, conn);
        if (!here.some((w) => w.person !== undefined)) {
          const from = g === "dm" ? this.#withoutSignIn(readTo) : undefined;
          if (from !== undefined) {
            this.#store.advanceCheckpoint(id, url, g, "anon", from);
          }
          this.#store.dropCheckpoints(id, url, g, "priv");
        }
        if (!here.some((w) => w.person === undefined)) {
          const openly = readTo("anon");
          if (openly !== undefined) {
            // The checkpoint of a quiet relay is minutes old, though nothing was missed since.
            const until = this.#places.get(url)?.watcher?.covers(id, g) ? this.#d.now() : openly;
            this.#store.advanceCheckpoint(id, url, g, "priv-u", until);
          }
          this.#store.dropCheckpoints(id, url, g, "anon");
        }
      }
    }
  }

  /**
   * From where on somebody's messages are read without the sign-in that is gone; `undefined` if nothing was
   * read here. Whether the relay shows them so is not known before it answers, and if it never does, this
   * stays in the database: so it must not say until when they were read as the person. It need not. All that
   * was read is among the seen ids, which are kept for four days, and whatever else the relay shows is new.
   * With the two days that a date may be too early, a day back leaves one for the relay to answer. If they
   * were read longer ago than that, it is two days: too far for the seen ids, which is told as a `gap`. It is
   * never before the first question, since what lay there earlier was not asked for.
   */
  #withoutSignIn(read: (conn: ConnRole) => number | undefined): number | undefined {
    const [asThem, openly, first] = [read("priv"), read("priv-u"), read("priv-b")];
    if (asThem === undefined) {
      return openly;
    }
    const aDayAgo = this.#d.now() - DAY;
    return Math.max(asThem < aDayAgo ? aDayAgo - DAY : aDayAgo, openly ?? 0, first ?? 0);
  }

  /**
   * Since when another relay than `here` has not brought the messages of a registration that it was read for,
   * or is to be read for once its person has signed in; `Infinity` if none owes any. What a new relay has
   * already may be one of those.
   *
   * One that has not signed them in yet owes from where that will begin, unless it was a moment ago: of two
   * relays one is always the first. How far it was read without a sign-in moves on meanwhile and says
   * nothing, since it may hold messages back.
   *
   * A gateway for many tells nobody: most often nothing was missed, and a `gap` stays for good.
   */
  #owed(id: string, here: string): number {
    if (this.#config.owner === undefined) {
      return Number.POSITIVE_INFINITY;
    }
    const { relays, wishes = [] } = this.#subs.get(id) ?? {};
    const since = [...(relays?.watch ?? [])].map(([url, { groups }]) => {
      const wish = wishes.find((w) => w.url === url && w.groups.includes("dm"));
      const watcher = wish
        ? this.#places.get(placeOf(wish))?.watcher
        : this.attached.find((w) => w.url === url);
      if (url === here || !groups.includes("dm") || watcher?.covers(id, "dm")) {
        return Number.POSITIVE_INFINITY;
      }
      const read = (conn: ConnRole) => this.#store.getCheckpoint(id, url, "dm", conn);
      const wanted = read("priv-b") ?? Number.POSITIVE_INFINITY;
      const begins = Math.min(wanted, read("priv-u") ?? wanted);
      return (
        read("priv") ??
        read("anon") ??
        (this.#d.now() - begins > A_MOMENT ? begins : Number.POSITIVE_INFINITY)
      );
    });
    return Math.min(...since);
  }

  #leave(p: Place, id: string): void {
    p.wanted.delete(id);
    p.along.delete(id);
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
        const linger = p.person === undefined ? timing.outsideLingerSeconds : 0;
        if (!p.watcher || now - p.idle >= linger) {
          this.#close(p);
          continue;
        }
        if (!p.fallback) {
          idle.push(p);
        }
      }
      if (p.watcher && p.patience.rests && !p.watcher.main.ready) {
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
    const { relays, wishes } = this.#subs.get(id) ?? {};
    const watchers = [
      ...this.attached.filter((w) => relays?.watch.has(w.url)),
      ...(wishes ?? []).map((w) => this.#places.get(placeOf(w))?.watcher),
    ];
    return watchers.every((w) => w?.covers(id) ?? false);
  }

  #wantedBy(id: string): string[] {
    return [...this.#config.attachedRelays, ...(this.#subs.get(id)?.relays.watch.keys() ?? [])];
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
    const w = this.#make(p.url, {
      fallback,
      patience,
      doors: this.#d.doors,
      ...(p.person === undefined
        ? { onSignInWanted: () => this.#signInWanted(p.url) }
        : { person: this.#person(p.url, p.person) }),
    });
    p.watcher = w;
    p.turn = now;
    for (const [id, groups] of p.wanted) {
      const known = this.#subs.get(id);
      if (known) {
        w.setSubscription(known.sub, groups);
      }
    }
    for (const known of this.#subs.values()) {
      this.#bringAlong(p, known);
    }
    w.start();
  }

  #person(url: string, pubkey: string): Person {
    const signIn = this.#d.signIns.at(url, pubkey);
    if (!signIn) {
      // A place of theirs goes with the signer.
      throw new Error("nobody to sign in as");
    }
    const isPublic = async (id: string) =>
      ((await this.#places.get(url)?.watcher?.anonymousLookup(id)) ?? null) !== null;
    return { pubkey, signIn, isPublic };
  }

  #close(p: Place): void {
    this.#places.delete(p.key);
    if (p.patience.untroubled && p.patience.known) {
      this.#patience.delete(p.key);
      this.#known.add(p.url);
    }
    if (p.person === undefined) {
      this.#store.forgetPosts(p.url);
    }
    void p.watcher?.stop();
  }

  /** The relays of a registration and how they are, those it is not watched on included. */
  states(sub: SubscriptionRow): RelayState[] {
    const known = this.#subs.get(sub.id);
    const { watch, leftOut } =
      known?.relays ?? watchedRelays(sub, this.#lists(sub.id), this.#config);
    const state = (groups: readonly Group[], s: GroupState): RelayState["states"] =>
      Object.fromEntries(groups.map((g) => [g, s]));
    const out = [...watch].map(([url, w]): RelayState => {
      const attached = this.#config.attachedRelays.includes(url);
      const states = state(w.groups, { state: "disconnected", message: null });
      if (known && attached) {
        Object.assign(states, this.attached.find((o) => o.url === url)?.groupStates(sub));
      } else if (known && w.groups.includes("post")) {
        states.post = this.#places.get(url)?.watcher?.groupStates(sub).post ?? NOT_FOR_POSTS;
      }
      // The anonymous connection comes first: where the person is signed in as well, that one counts.
      for (const wish of known?.wishes.filter((o) => o.url === url) ?? []) {
        const watcher = this.#places.get(placeOf(wish))?.watcher;
        const none = watcher ? undefined : state(wish.groups, this.#whyNot(wish));
        Object.assign(states, none, watcher?.groupStates(sub));
      }
      return { url, attached, ...w, states };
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
  #whyNot(wish: Wish): GroupState {
    const patience = this.#patience.get(placeOf(wish));
    if (patience?.waits) {
      return patience.state;
    }
    const message =
      patience && this.#hasToWait(patience) ? NEW_NAME : this.#full(wish) ? NO_PLACE : undefined;
    return message ? { state: "not-covered", message } : { state: "disconnected", message: null };
  }

  /** Whether an outside relay cannot be opened now, because there are enough. */
  #full({ url, person }: Wish): boolean {
    const { fallbackRelays, attachedRelays, maxExternalRelays } = this.#config;
    if (person === undefined && fallbackRelays.includes(url)) {
      return false;
    }
    const kept = fallbackRelays.filter(
      (f) => !attachedRelays.includes(f) && !this.#places.get(f)?.watcher,
    );
    return this.outside.length + kept.length >= maxExternalRelays;
  }

  /**
   * Outside relays by what they do, for the metrics and the health answer. One that is read
   * anonymously and signed in counts twice.
   */
  counts(): Record<
    "caught_up" | "catching_up" | "disconnected" | "left_alone" | "waiting",
    number
  > {
    const n = { caught_up: 0, catching_up: 0, disconnected: 0, left_alone: 0, waiting: 0 };
    for (const { watcher: w, patience } of this.#places.values()) {
      if (w?.main.ready) {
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
