/**
 * Watches one relay for every active subscription that wants it (GUIDE §1.1, §1.4, §1.13, §2.1).
 * An outside relay (§1.14) is read on the anonymous connection only, or, by a watcher of its own for
 * one person who gave the gateway a signer (§1.15), only on one signed in as them (`Outside.person`,
 * the privileged one here). An attached one has two:
 * a privileged connection authenticated (NIP-42) as the gateway key for restricted kinds
 * and configured mixed-ACL kinds, and an anonymous connection for public kinds. One logical
 * REQ per (subscription, filter group, connection), each with its own durable checkpoint;
 * baseline, frozen-checkpoint catch-up, live events, liveness probes with deadlines (a probe
 * that gets no EOSE in time forces a reconnect), and per-group diagnostic states computed
 * from every logical REQ the group needs.
 *
 * Logical REQs travel in wire REQs (`planner.ts`, after rx-nostr's `batch()`/`chunk()`):
 * changes are collected for a short window, logical REQs with the same kinds share a filter
 * (`#p` merged, the smallest `since`), and wires stay within the relay's limits (NIP-11
 * `limitation`, operator settings, limits learned from refusals). On receipt each event goes
 * to the members whose own filter it matches (kind, `p` tag, and `created_at` at or after
 * the member's own `since`), so every member sees exactly what its own REQ would have
 * returned. An EOSE advances only the members of that wire. New logical REQs go to new wires;
 * open wires are rebuilt only when the budget is short (compaction), when dead entries
 * dominate, when the relay truncated a merged answer, or when the limits changed; a moved
 * member keeps its state if its wire had not reached EOSE, and is re-sent from its own
 * checkpoint otherwise.
 *
 * Beside the posts it reads the users' own lists (`lists.ts`), with one subscription of the
 * anonymous connection that the posts can do without, and with what is left there the new posts of
 * people whom the users named (`posts.ts`).
 *
 * NIP-42 follows rx-nostr (penpenpng/rx-nostr, MIT; see `connection.ts`): privileged REQs
 * go out at once, a challenge may come at any time, and every privileged REQ is sent again
 * after the AUTH's `OK`. What a privileged REQ proves depends on the socket when it was
 * sent and when its results commit, and goes to separate durable checkpoints, so no rollback
 * is needed and nothing depends on which socket recorded what:
 * - sent and committed while authenticated with no challenge pending: `priv` (verified);
 * - sent and committed on a socket that never challenged: `priv-u` (unverified, NIP-WP);
 * - anything else (a challenge pending, failed, or answered after the REQ): nothing.
 * The first privileged REQ also records its send time (`priv-b`): a REQ with no `priv`
 * checkpoint replays from there (less the margin) once authenticated, so a late challenge
 * loses nothing that can be dated. Gift wraps cannot be dated, so a DM replay from a
 * boundary older than the margin reports the window as a `gap`. Signed in as a person, whose first
 * sign-in may take an hour, one that is dated after the boundary rings, and any other is a `gap` (`#missed`).
 * What a relay shows of a person's messages before the sign-in, or without one, proves nothing, since it may
 * hold others back. How far that was read is `priv-u` all the same, so that it is told from what is new (`#openly`).
 */
import {
  CATEGORY_KINDS,
  type Category,
  DM_KINDS,
  type FilterGroup,
  isEventShape,
  KIND,
  LIST_KINDS,
  type NostrEvent,
  PUBLIC_KINDS,
  verifyEvent,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { ConnRole, Store, SubscriptionRow } from "../db.ts";
import type { Intake, Phase } from "../intake.ts";
import type { Logger } from "../log.ts";
import type { Metrics } from "../metrics.ts";
import { categoriesOf } from "../opt-in.ts";
import { KeySigner } from "../signer.ts";
import type { Verifier } from "../verified.ts";
import { type Guest, RelayConnection } from "./connection.ts";
import type { Doors } from "./doors.ts";
import { Inflow } from "./inflow.ts";
import { ListRounds } from "./list-rounds.ts";
import { type ListQuestions, ListReader, neededLists } from "./lists.ts";
import { type Answer, Lookups } from "./lookups.ts";
import { fetchRelayInfo, type RelayInfo, RelayInfoRefused } from "./nip11.ts";
import { count, further, isCut, MAX_PAGES, newTally, PAGE_BYTES, type Tally } from "./pages.ts";
import { isRefusal, Patience } from "./patience.ts";
import {
  budget,
  type EffectiveLimits,
  isSubscriptionLimitMessage,
  type LimitValues,
  type PackedWire,
  type PlanEntry,
  pack,
  place,
  reqBytes,
  resolveLimits,
  victimOrder,
  wireUnits,
} from "./planner.ts";
import { PostReader } from "./posts.ts";
import { OwnSignIn, type PersonSignIn } from "./sign-in.ts";
import type { Group } from "./sources.ts";

const TWO_DAYS = 2 * 86400;
/** NIP-11 is fetched again on a reconnect when older than this (seconds). */
const RELAY_INFO_MAX_AGE = 3600;
/** Merged wires kept for a late truncation cap while NIP-11 is outstanding (a bound). */
const MAX_CAP_EVIDENCE = 4096;
/** No question for lists for this long after the relay found our questions too many (seconds). */
const NO_ROOM_FOR_LISTS = 86400;
/** So long the rest of a cut answer waits for a place among the relay's subscriptions (seconds). */
const NO_ROOM_FOR_PAGES = 120;
/** Who left an outside relay stands in its open REQs with others for so long at most (seconds). */
const NAMED_AFTER_LEAVING = 3600;
/** Of the places at an outside relay, those kept for asking on: with two more, five are free. */
const OUTSIDE_PAGES = 3;

/**
 * What outside relays are asked for: what is said, with reposts and reactions, or with zaps too. What
 * else somebody chose is sorted here, so that a relay reads no more of their settings from a filter.
 */
const EVERYTHING = [...PUBLIC_KINDS].sort((a, b) => a - b);
const without = (kinds: number[], ...left: number[]) => kinds.filter((k) => !left.includes(k));
const WITH_TAPS = without(EVERYTHING, KIND.zapReceipt);
const WITHOUT_TAPS = without(WITH_TAPS, KIND.repost, KIND.genericRepost, KIND.reaction);

const BOTH: readonly FilterGroup[] = ["public", "dm"];

/** Said in place of a relay's own words about a question for `post`. */
const FEWER_QUESTIONS = "rate-limited: this relay wants fewer questions";
/**
 * A NOTICE belongs to no question, and everybody who is read for at a relay is shown why it is left
 * alone: whom somebody else wants to hear of is not for them (GUIDE §1.16).
 */
const NAMES = /\b(?:[0-9a-f]{64}|npub1[0-9a-z]+)\b/gi;

/** A first sign-in that took longer than this may have cost messages (seconds). */
export const A_MOMENT = 60;

const NO_ROOM = "this server has no room for more people at this relay";
const NO_SIGN_IN = "the relay asks for a sign-in, and this server signs in at its own relays only";
const NO_SIGNER = "the relay asks for a sign-in, and you have given this server no signer";

/**
 * How often a quiet outside relay moves the checkpoints of its people on (seconds). A catch-up goes
 * back by the margin of an hour anyway, and each minute this would write most of the database anew.
 */
const OUTSIDE_CHECKPOINT = 600;

type Role = "anon" | "priv";
const ROLES: readonly Role[] = ["anon", "priv"];

/**
 * One attempt of a logical REQ (group, connection, subscription), carried by a wire REQ. A
 * new attempt replaces the previous one for every send, retry or move.
 */
interface ReqState {
  /** Logical REQ: (group, connection, subscription). */
  key: string;
  subId: string;
  pubkey: string;
  group: FilterGroup;
  conn: Role;
  kinds: number[];
  /** The wire REQ carrying this attempt (a late answer to an earlier wire is never taken for
   * this attempt). */
  wire: Wire;
  /** Connection generation the attempt was first sent on. */
  gen: number;
  /**
   * Identity of the attempt across carried moves (a move before EOSE keeps it): a result of an
   * earlier attempt of the key (superseded, re-sent) never acts on the current one.
   */
  lineage: number;
  /**
   * What the privileged socket was when the attempt was first sent: authenticated with no
   * challenge pending (`auth`), never challenged (`unverified`), or neither (`none`: replaced
   * after the pending AUTH, never advances). Always `auth` on the anonymous connection.
   */
  trust: "auth" | "unverified" | "none";
  /** The socket's `authEpoch` at send time: a later challenge makes the attempt stale. */
  epoch: number;
  /**
   * Set when the attempt replays from the first baseline boundary (no verified checkpoint
   * yet): the cutoff (the boundary less the margin, never before the subscription) before
   * which replayed events are baseline; gift wraps (undatable) are always baseline there.
   */
  boundary: number | undefined;
  /** Arrival phase (`live` after EOSE). */
  phase: Phase;
  /** Request phase, as computed when the attempt was first sent. */
  reqPhase: Phase;
  frozen: number | undefined;
  /** The member's own `since` (after the retention clamp): its local cutoff on receipt. */
  since: number;
  sentAt: number;
  eose: boolean;
  /** EOSE message received (set synchronously; `eose` flips after the commit). */
  eoseReceived: boolean;
  /** dm: an event of the group was delivered on this connection. */
  delivered: boolean;
  /**
   * dm: since when a message may be new though it is taken for read; `Infinity` if none may, or once a `gap`
   * says so. Not known before there is such a message.
   */
  missedSince: number | undefined;
  /** An event of this attempt failed to commit: never advance its checkpoint. */
  failed: boolean;
  /**
   * EOSE was received while this attempt's results could be trusted for coverage (see
   * `#advanceRole`): only then does it count as caught up and its checkpoint move.
   */
  covered: boolean;
  /** This attempt's EOSE advanced its checkpoint (what a cap learned later may have cut). */
  advanced: boolean;
  /**
   * The subscription's coverage needs this REQ (as `#compute`'s check when it was sent): not
   * the anonymous public REQ when the privileged one covers every public kind. Only a needed
   * REQ reports a `gap`.
   */
  needed: boolean;
  closed: string | null;
}

interface WireFilter {
  kinds: number[];
  pubkeys: Set<string>;
  since: number;
}

/** A wire REQ: what was actually sent, with the attempts (members) it carries. */
interface Wire {
  id: string;
  conn: Role;
  group: FilterGroup;
  gen: number;
  sentAt: number;
  /** Send order. */
  seq: number;
  /** When the first registration in it left. */
  leftAt: number | undefined;
  filters: WireFilter[];
  /** Length of the REQ as sent. */
  bytes: number;
  /** Every attempt sent in this wire (current or not). */
  members: ReqState[];
  /** Verified events of the last answer: before EOSE, or of the last page asked on for. */
  tally: Tally;
  eose: boolean;
  /**
   * The answer was cut, and the older events are asked for or could not be had: the wire brings
   * what comes now, but covers nobody yet.
   */
  paging: Paging | undefined;
  /** Sent by us, not closed by us, not `CLOSED` by the relay. */
  open: boolean;
  /** Answered (EOSE, CLOSED), timed out, or closed by us. */
  settled: boolean;
  timer: NodeJS.Timeout | undefined;
}

/** Asking on for the older events of a wire's cut answer (`pages.ts`). */
interface Paging {
  wire: Wire;
  /** The open question; `undefined` while it waits for a place among the relay's subscriptions. */
  id: string | undefined;
  /** When the first page was wanted. */
  since: number;
  asked: number;
  until: (number | undefined)[];
  tally: Tally;
  /** Asking on leads no further, and what is left is to be split or told as a `gap`. */
  spent: boolean;
  timer: NodeJS.Timeout | undefined;
}

/** A logical REQ to send: queued for the next flush, or a move planned by a flush. */
interface Intent {
  key: string;
  subId: string;
  group: FilterGroup;
  /** A move of this attempt (compaction, rebuild, truncation split, limit change). */
  move?: ReqState;
}

/** An intent with its request computed for this flush. */
interface Planned {
  key: string;
  sub: SubscriptionRow;
  group: FilterGroup;
  kinds: number[];
  since: number;
  move: ReqState | undefined;
  /** Carry the moved attempt's state over unchanged. */
  carry: boolean;
  phase: Phase;
  frozen: number | undefined;
  boundary: number | undefined;
  delivered: boolean;
  /** Store writes of today's per-REQ send, applied only if this is sent. */
  effects: (() => void)[];
}

interface Probe {
  /** `undefined`: no question but a ping, which the relay's program or a proxy answers. */
  id: string | undefined;
  conn: Role;
  gen: number;
  sentAt: number;
}

/** The REQs a subscription needs on one relay (anon public, priv mixed-ACL public, priv dm). */
export interface RequiredReq {
  group: FilterGroup;
  conn: Role;
  kinds: number[];
}

export interface GroupState {
  state: string;
  message: string | null;
}

export interface WatcherDeps {
  config: GatewayConfig;
  store: Store;
  intake: Intake;
  logger: Logger;
  metrics: Metrics;
  verifier: Verifier;
  now: () => number;
  /** A newer list of a subscription was read and stored. */
  onList: (subId: string) => void;
  /**
   * Since when another relay has not brought a subscription's messages; `Infinity` if none is late, and at a
   * gateway for many.
   */
  owed: (subId: string) => number;
}

/** A relay the gateway does not belong to. */
export interface Outside {
  /** One of the operator's list, not one that users name. */
  fallback: boolean;
  patience: Patience;
  doors: Doors;
  /** Read signed in as this person, for them alone (a personal gateway). Absent: anonymously. */
  person?: Person | undefined;
  /**
   * On the anonymous connection: the relay wants a sign-in for posts. True if somebody signs in there
   * on a connection beside this one, which then stays for what the public may read.
   */
  onSignInWanted?: () => boolean;
}

export interface Person {
  pubkey: string;
  signIn: PersonSignIn;
  /** Whether the public may read an event of the relay too. */
  isPublic: (id: string) => Promise<boolean>;
}

/** The filter groups a subscription's categories need (`dm` only while `dm` is on). */
const groupsOf = (categories: Category[], dm: boolean): Map<FilterGroup, number[]> => {
  const out = new Map<FilterGroup, number[]>();
  const pub = new Set<number>();
  for (const c of categories) {
    if (c === "dm") {
      if (dm) {
        out.set("dm", [...DM_KINDS]);
      }
    } else {
      // A `post` does not name the user, and has questions of its own.
      for (const k of c === "post" ? [] : CATEGORY_KINDS[c]) {
        pub.add(k);
      }
    }
  }
  if (pub.size > 0) {
    out.set(
      "public",
      [...pub].sort((a, b) => a - b),
    );
  }
  return out;
};

const parseKey = (key: string): { group: FilterGroup; conn: Role; subId: string } => ({
  group: key[0] === "d" ? "dm" : "public",
  conn: key[1] === "a" ? "anon" : "priv",
  subId: key.slice(3),
});

export class RelayWatcher {
  readonly url: string;
  readonly anon: RelayConnection;
  readonly priv: RelayConnection;
  /**
   * Whether the privileged connection is used at all: for DM notifications or mixed-ACL
   * public kinds. Without either it is never opened (no AUTH), and health does not need it.
   */
  readonly privileged: boolean;
  readonly #d: WatcherDeps;
  /** Not the gateway's own, and asked for as little as possible. */
  readonly #outside: Outside | undefined;
  /** The one connection an outside relay is read on; at an attached relay the anonymous one. */
  readonly #main: Role;
  /** New questions were held back when it was last looked. */
  #held = false;
  /** Outside: a relay that answers questions for posts may refuse those for messages. */
  readonly #messages: Patience;
  /** In logs and metrics. Not the address of a relay that users name: few people may use it. */
  readonly #label: string;
  readonly #subs = new Map<string, SubscriptionRow>();
  /** The subscriptions of each person. */
  readonly #devices = new Map<string, Set<string>>();
  /** The groups each subscription is watched for here. */
  readonly #groups = new Map<string, readonly Group[]>();
  /** Outside: logical REQs that were sent before, which newcomers must not push out. */
  readonly #placed = new Set<string>();
  /** Current attempt per logical key. */
  readonly #reqs = new Map<string, ReqState>();
  /** Open (and relay-closed, until dropped) wires by wire id. */
  readonly #wires = new Map<string, Wire>();
  readonly #chains = new Map<string, Promise<unknown>>();
  /** Anonymous reads by id, on the anonymous connection. */
  readonly #lookups: Lookups;
  /** Consecutive failed attempts per logical REQ (non-auth CLOSED, policy errors): backoff. */
  readonly #closedRetries = new Map<string, number>();
  /** Backoff retry per logical REQ (re-targets the current attempt). */
  readonly #retryTimers = new Map<string, NodeJS.Timeout>();
  /** Logical REQs whose last wire got no answer (the next no-answer retry backs off). */
  readonly #noAnswer = new Set<string>();
  /** Logical REQs waiting for a flush, per connection, in arrival order. */
  readonly #pending: Record<Role, Map<string, Intent>> = { anon: new Map(), priv: new Map() };
  readonly #flushTimers: Record<Role, NodeJS.Timeout | undefined> = {
    anon: undefined,
    priv: undefined,
  };
  /** Intents the last flush could not place (budget). */
  readonly #unplaced: Record<Role, number> = { anon: 0, priv: 0 };
  /** Subscription limit learned from refusals, for the socket's lifetime. */
  readonly #learned: Record<Role, number | undefined> = { anon: undefined, priv: undefined };
  /** Wires sent by the re-plan after a learned limit: refusals wait until they settle. */
  readonly #learnHold: Record<Role, Wire[] | undefined> = { anon: undefined, priv: undefined };
  #capture: Wire[] | undefined;
  /** Distinct pubkeys per wire learned from truncated answers, per group. */
  readonly #softCaps: Record<Role, Map<FilterGroup, number>> = { anon: new Map(), priv: new Map() };
  #nip11: LimitValues | undefined;
  #nip11At = 0;
  #nip11Fetching = false;
  /**
   * Merged wires that reached EOSE while a relay-information request was outstanding: their
   * result counts and members are kept, even once retired or their subscriptions removed or
   * replaced, until the request settles (bounded), so a truncation cap it declares is checked
   * against them (`#lateCap`).
   */
  #capEvidence: Wire[] = [];
  readonly #lists: ListQuestions;
  readonly #posts: PostReader;
  /** The lists each subscription needed when the reader was last told. */
  #listsOf = new Map<string, number[]>();
  #listsTimer: NodeJS.Timeout | undefined;
  #noListsUntil = 0;
  #probeTimer: NodeJS.Timeout | undefined;
  #probes: Probe[] = [];
  #pages: Paging[] = [];
  #pageSeq = 0;
  #seq = 0;
  #wireSeq = 0;
  #lineage = 0;
  /** Gateway clock of the last sign of life per connection (ready, or a probe's EOSE). */
  readonly liveAt: Record<Role, number> = { anon: 0, priv: 0 };
  /** Outside: the probe that moved checkpoints last. */
  #keptAt = 0;
  /** Outside: when an event of an answer came last, by `performance.now()`. */
  #answeredAt = Number.NEGATIVE_INFINITY;
  #stopped = false;

  /** Without `outside` it is an attached relay. */
  constructor(url: string, deps: WatcherDeps, outside?: Outside) {
    this.url = url;
    this.#d = deps;
    this.#outside = outside;
    this.#messages = new Patience(true, deps.now);
    const named = outside?.fallback === false;
    this.#label = named ? "external" : url;
    const { userAgent, secretKey, timing, reqPlanning } = deps.config;
    const common = { url, allowPrivate: this.#allowPrivate, ...this.#dial, userAgent };
    const guest = outside
      ? { guest: this.#guest(outside.patience), doors: outside.doors }
      : undefined;
    const person = outside?.person;
    this.#main = person ? "priv" : "anon";
    this.anon = new RelayConnection(
      {
        ...common,
        ...(named ? {} : { logger: deps.logger }),
        // Never opened by the watcher of a person.
        ...(person ? {} : guest),
        label: "anon",
      },
      this.#handlers("anon"),
    );
    const own = () => new OwnSignIn(new KeySigner(secretKey), timing.signerTimeoutSeconds * 1000);
    this.priv = new RelayConnection(
      {
        ...common,
        label: "priv",
        // The gateway's own key is for its own relays. At an outside one this connection is opened for a
        // person alone, and has nothing to sign in with otherwise.
        ...(!outside ? { signIn: own(), logger: deps.logger } : {}),
        ...(person ? { signIn: person.signIn, ...guest } : {}),
      },
      this.#handlers("priv"),
    );
    this.privileged = !outside && (deps.config.dm || deps.config.privilegedPublicKinds.length > 0);
    this.#lookups = new Lookups({
      conn: this.anon,
      room: () => this.#budget("anon").lookups - this.#openPages("anon"),
      freed: () => this.#askOn(),
      timeoutMs: timing.anonymousFetchTimeoutMs,
    });
    const lists = {
      room: () => this.#roomForLists(),
      limits: () => this.#limits("anon"),
      maxPubkeysPerFilter: reqPlanning.maxPubkeysPerFilter,
      marginSeconds: timing.marginSeconds,
      timeoutSeconds: timing.reqTimeoutSeconds,
      now: deps.now,
      req: (id: string, filters: Record<string, unknown>[]) => this.anon.req(id, filters),
      close: (id: string) => this.anon.close(id),
      onList: (e: NostrEvent) => this.#onList(e),
    };
    this.#lists = this.#outside
      ? new ListRounds({
          ...lists,
          held: (pubkey, kind) => this.#heldSince(pubkey, kind),
          answering: () => this.#answering(),
        })
      : new ListReader({ ...lists, turnSeconds: timing.probeIntervalSeconds });
    this.#posts = new PostReader({
      relay: url,
      label: this.#label,
      outside: outside !== undefined,
      store: deps.store,
      intake: deps.intake,
      logger: deps.logger,
      now: deps.now,
      marginSeconds: timing.marginSeconds,
      seenRetentionSeconds: timing.seenRetentionSeconds,
      maxPubkeysPerFilter: reqPlanning.maxPubkeysPerFilter,
      batchWindowMs: reqPlanning.batchWindowMs,
      subscription: (id) => this.#subs.get(id),
      limits: () => this.#limits("anon"),
      mayAsk: () => !this.#stopped && this.anon.ready && !this.#outside?.patience.waits,
      room: () => this.#roomForPosts(),
      roomForPage: () => this.#roomForPage("anon"),
      req: (id, filters) => this.anon.req(id, filters),
      close: (id) => this.anon.close(id),
      limitTime: (question, then) => this.#limitTime(question, then),
    });
  }

  #guest(patience: Patience): Guest {
    const { guest } = this.#d.config;
    return {
      patience,
      inflow: new Inflow({
        events: guest.eventsPerSecond,
        bytes: guest.bytesPerSecond,
        answered: guest.answeredEvents,
      }),
      maxEventBytes: guest.eventBytes,
      floodMs: guest.floodSeconds * 1000,
      onDropped: (reason) => this.#dropped(reason),
      onRefused: (state, retryAfter) => this.#refused(state, retryAfter),
    };
  }

  /** The connection everybody here is read on, at an outside relay. */
  get main(): RelayConnection {
    return this.#conn(this.#main);
  }

  /** An event of an outside relay that nobody will see. */
  #dropped(reason: "too_long" | "late" | "unasked" | "invalid"): void {
    this.#d.metrics.inc("nostr_push_outside_events_dropped_total", { reason });
  }

  /**
   * How much longer (ms) no answer from an outside relay counts as missing, because it is still
   * bringing another one, or because we do not read. It answers one question after the other, and
   * thousands of posts take longer to check than a question may take. Asked anew, it would begin
   * again with them.
   */
  #answering(): number {
    const { reqTimeoutSeconds } = this.#d.config.timing;
    const last = Math.max(this.#answeredAt, this.main.pausedUntil);
    return Math.max(0, last + reqTimeoutSeconds * 1000 - performance.now());
  }

  /** Runs `then` if a question has no answer in time. */
  #limitTime(question: { timer: NodeJS.Timeout | undefined }, then: () => void): void {
    const wait = (ms: number): void => {
      question.timer = setTimeout(() => {
        const more = this.#answering();
        if (more > 0) {
          wait(more);
        } else {
          then();
        }
      }, ms);
      question.timer.unref();
    };
    wait(this.#d.config.timing.reqTimeoutSeconds * 1000);
  }

  /** The operator's exception is for their own relays; users name the outside ones. */
  get #allowPrivate(): boolean {
    const { allowPrivateRelays, allowInsecureEndpoints } = this.#d.config;
    return this.#outside ? allowInsecureEndpoints : allowPrivateRelays;
  }

  get #dial(): { dialUrl?: string } {
    const dialUrl = this.#outside ? undefined : this.#d.config.relayDialUrls[this.url];
    return dialUrl === undefined ? {} : { dialUrl };
  }

  start(): void {
    this.#stopped = false;
    const asked = this.#fetchRelayInfo();
    if (this.#outside) {
      // It may say that it is not for us, or how it wants to be asked.
      void asked.then(() => this.#stopped || this.main.start());
    } else {
      this.anon.start();
    }
    if (this.privileged) {
      this.priv.start();
    }
    const interval = this.#d.config.timing.probeIntervalSeconds * 1000;
    this.#probeTimer = setInterval(() => this.#sendProbes(), interval);
    this.#probeTimer.unref();
  }

  /** Stops connections; waits for in-flight event commits. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#probeTimer);
    clearTimeout(this.#listsTimer);
    this.#lists.pause();
    for (const c of ROLES) {
      clearTimeout(this.#flushTimers[c]);
      this.#flushTimers[c] = undefined;
    }
    for (const w of this.#wires.values()) {
      clearTimeout(w.timer);
      clearTimeout(w.paging?.timer);
    }
    for (const t of this.#retryTimers.values()) {
      clearTimeout(t);
    }
    this.#retryTimers.clear();
    this.#lookups.drop();
    this.anon.stop();
    this.priv.stop();
    await Promise.allSettled([...this.#chains.values(), this.#posts.stop()]);
  }

  #conn(c: Role): RelayConnection {
    return c === "anon" ? this.anon : this.priv;
  }

  /**
   * The checkpoint this attempt may advance now, if any: it must still be the current
   * attempt, sent on the current socket, open (no CLOSED) and without a failed commit. On the
   * privileged connection, results count only if the socket's AUTH standing is the one the
   * attempt was sent under and still holds: authenticated with no challenge since (`priv`),
   * or never challenged at all (`priv-u`, the NIP's `unverified` mode). While a challenge is
   * pending nothing advances.
   */
  #advanceRole(r: ReqState): ConnRole | false {
    const c = this.#conn(r.conn);
    if (
      this.#stopped ||
      this.#reqs.get(r.key) !== r ||
      r.gen !== c.generation ||
      !c.ready ||
      r.closed !== null ||
      r.failed ||
      r.wire.paging !== undefined ||
      !this.#subs.has(r.subId)
    ) {
      return false;
    }
    if (r.conn === "anon") {
      return "anon";
    }
    if (r.epoch !== c.authEpoch || c.authPending) {
      return false;
    }
    if (r.trust === "auth" && c.state === "authenticated") {
      return "priv";
    }
    if (r.trust === "unverified" && c.state === "open" && !c.challenged) {
      return "priv-u";
    }
    return false;
  }

  /**
   * Whether an attempt has brought all that the relay shows of a person's messages without a sign-in, and
   * goes on doing so. That covers nothing, but it was read: what the relay shows that way later is new.
   */
  #openly(r: ReqState): boolean {
    return (
      this.#outside?.person !== undefined &&
      r.group === "dm" &&
      r.trust !== "auth" &&
      r.eoseReceived &&
      !this.#stopped &&
      this.#reqs.get(r.key) === r &&
      r.gen === this.priv.generation &&
      this.priv.ready &&
      r.closed === null &&
      !r.failed &&
      r.wire.paging === undefined
    );
  }

  /** The privileged socket's AUTH standing for a REQ sent now. */
  #privTrust(): ReqState["trust"] {
    const c = this.priv;
    if (c.authPending) {
      return "none";
    }
    if (c.state === "authenticated") {
      return "auth";
    }
    return c.state === "open" && !c.challenged ? "unverified" : "none";
  }

  #handlers(c: Role) {
    return {
      onOpen: () => {
        this.#d.logger.info("relay connected", { relay: this.#label, conn: c });
      },
      onReady: () => {
        this.liveAt[c] = this.#d.now();
        if (this.#nip11At > 0 && this.#d.now() - this.#nip11At > RELAY_INFO_MAX_AGE) {
          void this.#fetchRelayInfo();
        }
        for (const sub of this.#subs.values()) {
          this.#enqueueSub(sub, c);
        }
        this.#flushNow(c);
        if (c === "anon") {
          this.#lists.ask();
          this.#posts.look();
        }
      },
      onChallenge: () => {
        // Whatever the privileged REQs returned so far is not known to be authenticated
        // (or, on a re-challenge, still authorised): no coverage until they are re-sent.
        let late = false;
        for (const r of this.#reqs.values()) {
          if (r.conn === "priv") {
            late ||= r.eoseReceived;
            r.covered = false;
            // A DM received before the challenge says nothing about access after it.
            r.delivered = false;
          }
        }
        if (late) {
          this.#d.logger.info("relay challenged after EOSE", { relay: this.#label });
        }
      },
      onAuthenticated: () => {
        // As rx-nostr re-sends its auth-required REQs after a successful AUTH.
        this.liveAt[c] = this.#d.now();
        for (const sub of this.#subs.values()) {
          this.#enqueueSub(sub, c);
        }
        this.#flushNow(c);
      },
      onAuthFailed: (message: string) => {
        this.#d.logger.warn("relay auth failed", {
          relay: this.#label,
          // What the relay says to a person is theirs, and may repeat what was signed.
          ...(this.#outside ? {} : { reason: message.slice(0, 60) }),
        });
      },
      onEvent: (subId: string, event: unknown) => this.#onEvent(c, subId, event),
      onEose: (subId: string) => this.#onEose(c, subId),
      onMore: (subId: string) => {
        if (this.#wires.get(subId)?.group === "public") {
          this.#outside?.onSignInWanted?.();
        }
      },
      onClosed: (subId: string, message: string) => {
        const tooMany = isSubscriptionLimitMessage(message);
        if (PostReader.owns(subId)) {
          if (message.startsWith("rate-limited:")) {
            this.#heed(FEWER_QUESTIONS, undefined);
          }
          this.#posts.onClosed(subId, message, tooMany);
          return;
        }
        const wire = this.#wires.get(subId);
        if (wire || subId.startsWith("pg:")) {
          // First of all, or what is done about it would ask the next question.
          this.#heed(message, wire);
        }
        // Where there are too many questions, one for other people's posts ends before any other.
        const gaveWay = c === "anon" && tooMany && this.#posts.giveWay();
        this.#onClosed(c, subId, message, gaveWay);
        if (!gaveWay) {
          this.#checkRoomForLists(c, message);
        }
      },
      onPong: () => {
        const ping = this.#probes.find((p) => p.id === undefined && p.conn === c);
        this.#probes = this.#probes.filter((p) => p !== ping);
        if (ping?.gen === this.#conn(c).generation) {
          this.liveAt[c] = Math.max(this.liveAt[c], this.#d.now());
        }
      },
      onNotice: (message: string) => {
        if (c === "anon" && isSubscriptionLimitMessage(message) && this.#posts.giveWay()) {
          return;
        }
        this.#onNotice(c, message);
        this.#checkRoomForLists(c, message);
        this.#heed(message.replace(NAMES, "..."), undefined);
      },
      onDisconnect: () => {
        this.#d.logger.warn("relay disconnected", { relay: this.#label, conn: c });
        for (const [key, r] of this.#reqs) {
          if (r.conn === c) {
            this.#reqs.delete(key);
          }
        }
        for (const [id, w] of this.#wires) {
          if (w.conn === c) {
            clearTimeout(w.timer);
            clearTimeout(w.paging?.timer);
            w.open = false;
            w.settled = true;
            this.#wires.delete(id);
          }
        }
        for (const [key, t] of this.#retryTimers) {
          if (parseKey(key).conn === c) {
            clearTimeout(t);
            this.#retryTimers.delete(key);
          }
        }
        for (const key of [...this.#closedRetries.keys(), ...this.#noAnswer]) {
          if (parseKey(key).conn === c) {
            // A new socket starts the backoff afresh.
            this.#closedRetries.delete(key);
            this.#noAnswer.delete(key);
          }
        }
        this.#pending[c].clear();
        this.#unplaced[c] = 0;
        clearTimeout(this.#flushTimers[c]);
        this.#flushTimers[c] = undefined;
        this.#learned[c] = undefined;
        this.#learnHold[c] = undefined;
        this.#softCaps[c].clear();
        this.#probes = this.#probes.filter((p) => p.conn !== c);
        this.#pages = this.#pages.filter((p) => p.wire.conn !== c);
        if (c === "anon") {
          this.#lookups.drop();
          this.#lists.disconnected();
          this.#posts.disconnected();
        }
      },
    };
  }

  /**
   * At an outside relay: whether it does not want to be asked, now or at all. What it answers
   * already goes on; where there is nothing, we hang up. `refused`: the question it did not take.
   */
  #heed(message: string, refused: Wire | undefined): void {
    const patience = this.#outside?.patience;
    if (!patience || isSubscriptionLimitMessage(message)) {
      return;
    }
    if (this.priv.wantsSignIn(message)) {
      return;
    }
    const signIn =
      refused?.group === "public" &&
      message.startsWith("auth-required:") &&
      // Signed in as a person it is no refusal: their sign-in is on its way, or fails and says so.
      this.#outside?.person === undefined;
    if (!signIn && !isRefusal(message)) {
      return;
    }
    if (signIn && this.#outside?.onSignInWanted?.()) {
      return;
    }
    const open = this.#openWires(this.#main).filter((w) => w !== refused);
    if (
      refused?.group === "dm" &&
      !message.startsWith("rate-limited:") &&
      open.some((w) => w.group === "public")
    ) {
      // Messages are for their recipient, as many say. The posts of everybody here go on.
      this.#messages.refused({ state: "rejected", message });
      return;
    }
    const idle = open.length === 0;
    if (!signIn) {
      this.#refused({ state: "rejected", message });
    } else if (idle) {
      patience.closedToUs(message);
    }
    if (idle) {
      this.main.hangUp();
    }
  }

  #refused(state: GroupState, retryAfter?: number): void {
    const patience = this.#outside?.patience;
    if (patience?.refused(state, retryAfter)) {
      // Not its words: they may name somebody.
      this.#d.logger.warn("relay refused, left alone for a while", {
        relay: this.#label,
        ms: Math.round((patience.until - this.#d.now()) * 1000),
      });
    }
  }

  /** Asks an outside relay what was held back, once it may be asked again, and a person's signer. */
  look(): void {
    this.priv.retrySignIn();
    const held = this.#outside?.patience.waits === true;
    if (this.#held && !held && this.main.ready) {
      this.#flush(this.#main);
      this.#askOn();
      this.#lists.ask();
      this.#posts.look();
    }
    this.#held = held;
  }

  /** Adds or refreshes a subscription (re-REQs with catch-up from stored checkpoints). */
  setSubscription(sub: SubscriptionRow, groups: readonly Group[]): void {
    const person = this.#outside?.person;
    if (person && person.pubkey !== sub.pubkey) {
      throw new Error("nobody else is read for on a connection signed in as a person");
    }
    const active = sub.status === "active" && groups.length > 0;
    this.#readPostsFor(sub, active && groups.includes("post"));
    const asked = (o: SubscriptionRow) => JSON.stringify(this.required(o));
    const known = this.#subs.get(sub.id);
    if (this.#outside && active && known) {
      const before = asked(known);
      this.#groups.set(sub.id, groups);
      if (asked(sub) === before) {
        // The relay is asked the same: it need not learn that somebody changed their settings.
        this.#subs.set(sub.id, sub);
        this.#updateLists();
        return;
      }
    }
    this.#remove(sub.id);
    if (!active) {
      return;
    }
    this.#subs.set(sub.id, sub);
    this.#devices.set(sub.pubkey, (this.#devices.get(sub.pubkey) ?? new Set()).add(sub.id));
    this.#groups.set(sub.id, groups);
    for (const group of this.#outside ? BOTH : []) {
      if (this.#d.store.getCheckpoint(sub.id, this.url, group, this.#main) !== undefined) {
        this.#placed.add(this.#key(group, this.#main, sub.id));
      }
    }
    this.#updateLists();
    for (const c of ROLES) {
      if (this.#conn(c).ready) {
        this.#enqueueSub(sub, c);
        this.#schedule(c);
      }
    }
  }

  /** Replaces the stored row (lease, token, endpoint) without touching the REQs. */
  refreshSubscription(sub: SubscriptionRow): void {
    if (this.#subs.has(sub.id)) {
      this.#subs.set(sub.id, sub);
    }
  }

  #readPostsFor({ id, pubkey }: SubscriptionRow, on: boolean): void {
    this.#posts.set(id, pubkey, on ? this.#d.store.getAuthors(id) : undefined);
  }

  /** A registration that is read for here named other people for `post`. */
  authorsChanged(subId: string): void {
    const sub = this.#subs.get(subId);
    if (sub) {
      this.#readPostsFor(sub, this.#groups.get(subId)?.includes("post") === true);
    }
  }

  removeSubscription(subId: string): void {
    const sub = this.#subs.get(subId);
    if (sub) {
      this.#readPostsFor(sub, false);
      this.#remove(subId);
    }
  }

  #remove(subId: string): void {
    const sub = this.#subs.get(subId);
    if (!sub) {
      return;
    }
    this.#subs.delete(subId);
    const others = this.#devices.get(sub.pubkey);
    others?.delete(subId);
    if (others?.size === 0) {
      this.#devices.delete(sub.pubkey);
    }
    this.#groups.delete(subId);
    this.#updateLists();
    const touched = new Set<Wire>();
    for (const c of ROLES) {
      for (const group of ["public", "dm"] as const) {
        const key = this.#key(group, c, subId);
        const r = this.#reqs.get(key);
        if (r) {
          this.#reqs.delete(key);
          touched.add(r.wire);
        }
        clearTimeout(this.#retryTimers.get(key));
        this.#retryTimers.delete(key);
        this.#closedRetries.delete(key);
        this.#noAnswer.delete(key);
        this.#pending[c].delete(key);
        this.#placed.delete(key);
      }
    }
    // A wire left with no live member is closed at once.
    for (const w of touched) {
      w.leftAt ??= this.#d.now();
      if (w.open && this.#live(w).length === 0) {
        this.#closeWire(w);
      }
    }
  }

  hasSubscription(subId: string): boolean {
    return this.#subs.has(subId);
  }

  /** The subscriptions watched here. */
  subscriptionIds(): string[] {
    return [...this.#subs.keys()];
  }

  #key(group: FilterGroup, conn: Role, subId: string): string {
    return `${group === "dm" ? "d" : "p"}${conn === "anon" ? "a" : "p"}:${subId}`;
  }

  /** The kinds a subscription is watched for here, by group. */
  #wants(sub: SubscriptionRow): Map<FilterGroup, number[]> {
    const { dm, externalDm } = this.#d.config;
    const categories = categoriesOf(sub.preferences, this.#d.config);
    const wants = groupsOf(categories, this.#outside ? externalDm : dm);
    const here = this.#groups.get(sub.id) ?? BOTH;
    for (const [group, kinds] of wants) {
      if (!here.includes(group)) {
        wants.delete(group);
      } else if (this.#outside && group === "public") {
        const holds = (set: number[]) => kinds.every((k) => set.includes(k));
        wants.set(group, [WITHOUT_TAPS, WITH_TAPS].find(holds) ?? EVERYTHING);
      }
    }
    return wants;
  }

  /** The REQs a subscription needs here, and which of them its groups' coverage needs. */
  required(sub: SubscriptionRow): RequiredReq[] {
    const groups = this.#wants(sub);
    if (this.#outside) {
      return [...groups].map(([group, kinds]) => ({ group, conn: this.#main, kinds }));
    }
    const out: RequiredReq[] = [];
    const pub = groups.get("public");
    if (pub) {
      const mixed = pub.filter((k) => this.#d.config.privilegedPublicKinds.includes(k));
      // The anonymous REQ is needed unless the privileged one covers every public kind.
      if (mixed.length < pub.length) {
        out.push({ group: "public", conn: "anon", kinds: pub });
      }
      if (mixed.length > 0) {
        out.push({ group: "public", conn: "priv", kinds: mixed });
      }
    }
    const dm = groups.get("dm");
    if (dm) {
      out.push({ group: "dm", conn: "priv", kinds: dm });
    }
    return out;
  }

  /** The kinds of a subscription's logical REQ for (group, connection), if it has one. */
  #kindsFor(sub: SubscriptionRow, group: FilterGroup, conn: Role): number[] | undefined {
    if (conn === "anon" && !this.#outside) {
      // Public kinds are always also asked anonymously (readability is then known at once).
      return group === "public" ? this.#wants(sub).get(group) : undefined;
    }
    return this.required(sub).find((n) => n.group === group && n.conn === conn)?.kinds;
  }

  /** Queues every logical REQ of a subscription on one connection. */
  #enqueueSub(sub: SubscriptionRow, conn: Role): void {
    for (const group of ["public", "dm"] as const) {
      if (this.#kindsFor(sub, group, conn)) {
        this.#enqueue({ key: this.#key(group, conn, sub.id), subId: sub.id, group });
      }
    }
  }

  /** Queues a logical REQ (one per key, in order of its latest arrival). */
  #enqueue(it: Intent): void {
    const pend = this.#pending[parseKey(it.key).conn];
    pend.delete(it.key);
    pend.set(it.key, it);
  }

  // ---------------------------------------------------------------- limits

  /** Effective limits for one connection (learned subscription limit included). */
  #limits(conn: Role): EffectiveLimits {
    const p = this.#d.config.reqPlanning;
    const base = resolveLimits({
      ...(p.limits[this.url] ? { override: p.limits[this.url] } : {}),
      ...(this.#nip11 ? { nip11: this.#nip11 } : {}),
      ...(p.limits["*"] ? { fallback: p.limits["*"] } : {}),
    });
    const learned = this.#learned[conn];
    return learned === undefined
      ? base
      : { ...base, maxSubscriptions: Math.min(base.maxSubscriptions, learned) };
  }

  #budget(conn: Role): { wires: number; lookups: number; lists: number } {
    return budget(
      this.#limits(conn).maxSubscriptions,
      conn,
      this.#outside ? OUTSIDE_PAGES : this.#d.config.reqPlanning.maxConcurrentLookups,
    );
  }

  async #fetchRelayInfo(): Promise<void> {
    const { reqPlanning: p, userAgent } = this.#d.config;
    if (!p.nip11 || this.#nip11Fetching) {
      return;
    }
    this.#nip11Fetching = true;
    this.#nip11At = this.#d.now();
    await fetchRelayInfo({
      url: this.url,
      allowPrivate: this.#allowPrivate,
      ...this.#dial,
      timeoutMs: p.relayInfoTimeoutMs,
      userAgent,
    })
      .then(
        (info) => {
          if (!this.#stopped) {
            this.#applyRelayInfo(info);
          }
        },
        (e: unknown) => {
          this.#d.logger.debug("relay information unavailable", { relay: this.#label });
          if (e instanceof RelayInfoRefused && e.status === 429) {
            const message = "the relay refused its description (HTTP 429)";
            this.#refused({ state: "rejected", message }, e.retryAfter);
          }
        },
      )
      .finally(() => {
        this.#nip11Fetching = false;
        this.#capEvidence = [];
      });
  }

  /**
   * New NIP-11 limits: open wires that now break `max_filters` or `max_message_length`, and
   * the excess over the new budget, are re-planned (moves; a wire that may not move yet is
   * re-planned once it may, see `#needsFlush`); a lower truncation cap reports the windows of
   * covered merged wires it would have truncated. A raise changes nothing sent.
   */
  #applyRelayInfo({ limits, closed }: RelayInfo): void {
    if (this.#outside && !this.#outside.person && closed !== undefined) {
      // The description tells the public to stay away, so nothing is asked anonymously here.
      this.#outside.onSignInWanted?.();
      this.#outside.patience.closedToUs(closed);
      this.anon.hangUp();
    }
    const before = { anon: this.#limits("anon"), priv: this.#limits("priv") };
    this.#nip11 = limits;
    for (const c of ROLES) {
      const after = this.#limits(c);
      if (after.truncationCap < before[c].truncationCap) {
        this.#lateCap(c, after.truncationCap);
      }
      if (this.#conn(c).ready) {
        this.#flush(c);
      }
    }
    this.#lookups.pump();
    if (this.#lists.open !== this.#roomForLists()) {
      this.#lists.ask();
    }
  }

  /** Whether an open wire breaks the connection's current `max_filters` or message size. */
  #violates(w: Wire, lim: EffectiveLimits): boolean {
    return w.filters.length > lim.maxFilters || w.bytes > lim.maxMessageLength;
  }

  /**
   * A truncation cap learned after merged wires reached EOSE: the checkpoints their EOSE
   * advanced (or advances once the queued commit runs) cannot be undone, so each such needed
   * member's catch-up window is reported as a gap. Open wires are checked, and so are wires
   * retired since their EOSE while the relay information was outstanding (`#capEvidence`).
   * Every attempt the wire carried counts, current or not, whether its subscription was
   * since replaced (PATCH), paused or deleted: the store writes no gap for a deleted one.
   */
  #lateCap(conn: Role, cap: number): void {
    const gapIfAdvanced = (m: ReqState) => {
      if (m.advanced && m.needed && m.reqPhase === "catchup" && m.frozen !== undefined) {
        this.#d.store.setGap(m.subId, m.frozen, m.sentAt);
      }
    };
    const wires = new Set([
      ...this.#openWires(conn),
      ...this.#capEvidence.filter((w) => w.conn === conn),
    ]);
    for (const w of wires) {
      if (!w.eose || wireUnits(this.#unitFilters(w)) < 2) {
        continue;
      }
      if (!isCut(w.tally, cap)) {
        continue;
      }
      for (const m of w.members) {
        if (m.eoseReceived && !m.eose) {
          // Decided after the queued commit, even if the member was re-planned since.
          void this.#chain(m.subId, () => gapIfAdvanced(m));
        } else {
          gapIfAdvanced(m);
        }
      }
    }
  }

  // ---------------------------------------------------------------- lists

  #roomForLists(): boolean {
    return (
      !this.#stopped &&
      this.anon.ready &&
      !this.#outside?.patience.waits &&
      this.#budget("anon").lists > 0 &&
      this.#d.now() >= this.#noListsUntil
    );
  }

  /** Tells the reader who is here now, once for all changes of one window. */
  #updateLists(): void {
    if (this.#stopped || this.#listsTimer !== undefined) {
      return;
    }
    this.#listsTimer = setTimeout(() => {
      this.#listsTimer = undefined;
      const before = this.#listsOf;
      this.#listsOf = new Map();
      const needs = new Map<string, { kinds: number[]; again: boolean }>();
      for (const sub of this.#subs.values()) {
        const kinds = neededLists(sub, this.#d.config);
        this.#listsOf.set(sub.id, kinds);
        if (kinds.length > 0) {
          const n = needs.get(sub.pubkey) ?? { kinds: [], again: false };
          n.kinds = LIST_KINDS.filter((k) => n.kinds.includes(k) || kinds.includes(k));
          // Lists are kept for each subscription: a second device has none of the first's.
          n.again ||= kinds.some((k) => !before.get(sub.id)?.includes(k));
          needs.set(sub.pubkey, n);
        }
      }
      this.#lists.update(needs);
    }, this.#d.config.reqPlanning.batchWindowMs);
    this.#listsTimer.unref();
  }

  /** The subscriptions of a person that need a list of theirs. */
  #needing(pubkey: string, kind: number): SubscriptionRow[] {
    return [...(this.#devices.get(pubkey) ?? [])]
      .flatMap((id) => this.#subs.get(id) ?? [])
      .filter((sub) => neededLists(sub, this.#d.config).includes(kind));
  }

  /** The age of the oldest copy held of a person's list, if each of their subscriptions has one. */
  #heldSince(pubkey: string, kind: number): number | undefined {
    const held = this.#needing(pubkey, kind).map(
      (sub) => this.#d.store.getList(sub.id, kind)?.created_at,
    );
    return held.includes(undefined) ? undefined : Math.min(...(held as number[]));
  }

  /** Keeps a list a registered user published, if it is newer than what a client brought. */
  #onList(raw: NostrEvent): boolean {
    const { store, config, metrics } = this.#d;
    if (!verifyEvent(raw)) {
      metrics.inc("nostr_push_invalid_events_total", { relay: this.#label });
      return false;
    }
    // As much as a client may send.
    if (Buffer.byteLength(JSON.stringify(raw)) > config.limits.max_body_bytes) {
      return false;
    }
    for (const sub of this.#needing(raw.pubkey, raw.kind)) {
      void this.#chain(sub.id, () => {
        // The admin CLI may have deleted it meanwhile.
        if (store.tx(() => store.getSubscription(sub.id) && store.putList(sub.id, raw))) {
          metrics.inc("nostr_push_lists_read_total", { relay: this.#label });
          this.#d.onList(sub.id);
        }
      });
    }
    return true;
  }

  /**
   * Where the relay refuses any question because there are too many, the one for lists gives its
   * place back: posts come first. For a day, or every new socket would begin with a refusal;
   * then the first probe asks again.
   */
  #checkRoomForLists(conn: Role, message: string): void {
    if (conn !== "anon" || !isSubscriptionLimitMessage(message)) {
      return;
    }
    this.#lists.pause();
    if (this.#noListsUntil <= this.#d.now()) {
      this.#d.logger.warn("relay has no room for the question for lists", { relay: this.#label });
    }
    this.#noListsUntil = this.#d.now() + NO_ROOM_FOR_LISTS;
  }

  /** REQs of the anonymous connection that what is addressed to the users leaves free. */
  #roomForPosts(): number {
    const conn = "anon";
    const { wires } = this.#budget(conn);
    return this.#unplaced[conn] > 0
      ? 0
      : Math.max(0, wires - this.#openWires(conn).length - this.#keptForRetry(conn));
  }

  // ---------------------------------------------------------------- planning

  #openWires(conn: Role): Wire[] {
    const gen = this.#conn(conn).generation;
    return [...this.#wires.values()].filter((w) => w.conn === conn && w.open && w.gen === gen);
  }

  /** The current attempts a wire carries. */
  #live(w: Wire): ReqState[] {
    return w.members.filter((m) => this.#reqs.get(m.key) === m);
  }

  #filtersOf(w: Wire): Record<string, unknown>[] {
    return w.filters.map((f) => ({ kinds: f.kinds, "#p": [...f.pubkeys], since: f.since }));
  }

  #unitFilters(w: Wire): { kinds: number[]; pubkeys: string[] }[] {
    return w.filters.map((f) => ({ kinds: f.kinds, pubkeys: [...f.pubkeys] }));
  }

  /**
   * Whether a wire may be retired by a compaction, rebuild or limit change: not while the rest of
   * a cut answer is asked for, a member's EOSE commit is queued or a member's EOSE did not cover it (those wait for the
   * AUTH's OK or their retry, which re-send them anyway).
   */
  #movable(w: Wire): boolean {
    return (
      w.paging === undefined && this.#live(w).every((m) => !m.eoseReceived || (m.eose && m.covered))
    );
  }

  #schedule(conn: Role): void {
    if (this.#stopped) {
      return;
    }
    const window = this.#d.config.reqPlanning.batchWindowMs;
    if (window === 0) {
      this.#flush(conn);
      return;
    }
    if (this.#flushTimers[conn] === undefined) {
      const t = setTimeout(() => {
        this.#flushTimers[conn] = undefined;
        this.#flush(conn);
      }, window);
      t.unref();
      this.#flushTimers[conn] = t;
    }
  }

  #flushNow(conn: Role): void {
    clearTimeout(this.#flushTimers[conn]);
    this.#flushTimers[conn] = undefined;
    this.#flush(conn);
  }

  /**
   * Whether a flush has work: queued intents, wires over budget, wires to rebuild, or wires
   * that break the current limits and may now move.
   */
  #needsFlush(conn: Role): boolean {
    if (this.#pending[conn].size > 0) {
      return true;
    }
    const open = this.#openWires(conn);
    const lim = this.#limits(conn);
    return (
      open.length > this.#budget(conn).wires ||
      open.some((w) => this.#rebuild(w) || (this.#violates(w, lim) && this.#movable(w)))
    );
  }

  /**
   * A wire with as many dead entries as live ones is rebuilt (when it may move), at an outside
   * relay also one that has asked long enough about somebody who left.
   */
  #rebuild(w: Wire): boolean {
    const live = this.#live(w).length;
    const long =
      this.#outside && w.leftAt !== undefined && this.#d.now() - w.leftAt >= NAMED_AFTER_LEAVING;
    return live > 0 && (long || w.members.length - live >= live) && this.#movable(w);
  }

  /**
   * Wires to keep free at an outside relay for people whose REQ it refused, until their retry:
   * somebody new must not take their place meanwhile.
   */
  #keptForRetry(conn: Role): number {
    if (!this.#outside || this.#retryTimers.size === 0) {
      return 0;
    }
    const refused = [...this.#retryTimers.keys()].flatMap((key) => {
      const r = this.#reqs.get(key);
      return r?.conn === conn && !r.wire.open
        ? [{ ref: r, group: r.group, pubkey: r.pubkey, kinds: r.kinds, since: r.since }]
        : [];
    });
    return this.#packEntries(conn, refused, true).length;
  }

  /**
   * The request of one intent, computed with the flush's clock and AUTH standing: a carried
   * attempt (moved before its EOSE on the same socket and AUTH epoch) keeps its state; any
   * other is computed as today's per-REQ send, with its store writes deferred to the send.
   */
  #plan(it: Intent, sub: SubscriptionRow, kinds: number[], now: number, trust: ReqState["trust"]) {
    const conn = parseKey(it.key).conn;
    const c = this.#conn(conn);
    const m = it.move !== undefined && this.#reqs.get(it.key) === it.move ? it.move : undefined;
    const same = m !== undefined && m.gen === c.generation && m.epoch === c.authEpoch;
    if (m && same && !m.eoseReceived && m.closed === null) {
      return {
        key: it.key,
        sub,
        group: it.group,
        kinds: m.kinds,
        since: m.since,
        move: m,
        carry: true,
        phase: m.reqPhase,
        frozen: m.frozen,
        boundary: m.boundary,
        delivered: m.delivered,
        effects: [],
      } satisfies Planned;
    }
    return {
      ...this.#compute(sub, it.group, conn, now, trust),
      key: it.key,
      sub,
      group: it.group,
      kinds,
      move: m,
      carry: false,
      // A move re-sent after its EOSE keeps its DM evidence on the same socket and epoch.
      delivered: m !== undefined && same ? m.delivered : false,
    } satisfies Planned;
  }

  /** Today's per-REQ computation: `since`, phases and boundary, and its store writes. */
  #compute(
    sub: SubscriptionRow,
    group: FilterGroup,
    conn: Role,
    now: number,
    trust: ReqState["trust"],
  ): Pick<Planned, "since" | "phase" | "frozen" | "boundary" | "effects"> {
    const { store, config } = this.#d;
    const M = config.timing.marginSeconds;
    const R = config.timing.seenRetentionSeconds;
    const effects: (() => void)[] = [];
    let cp: number | undefined;
    let boundary: number | undefined;
    /** Unverified coverage was claimed since the boundary (an EOSE before the challenge). */
    let claimed = false;
    /** How far a person's messages were read without a sign-in. */
    let openly: number | undefined;
    if (conn === "anon") {
      cp = store.getCheckpoint(sub.id, this.url, group, "anon");
      if (cp === undefined && this.#outside) {
        // Its first REQ here: from when on the registration wanted this relay.
        boundary = store.getCheckpoint(sub.id, this.url, group, "anon-b") ?? now;
      }
    } else {
      // Durable per role, so the recovery point survives any socket: verified coverage
      // only, except on a relay that has not challenged (then also unverified coverage).
      const verified = store.getCheckpoint(sub.id, this.url, group, "priv");
      const unverified = store.getCheckpoint(sub.id, this.url, group, "priv-u");
      openly = this.#outside?.person && group === "dm" ? unverified : undefined;
      const shown = trust === "unverified" ? unverified : trust === "none" ? openly : undefined;
      cp = shown !== undefined ? Math.max(verified ?? shown, shown) : verified;
      if (cp === undefined) {
        boundary = store.getCheckpoint(sub.id, this.url, group, "priv-b");
        claimed = trust === "auth" && unverified !== undefined;
      }
    }
    // An optional REQ (the anonymous public REQ when the privileged one covers every public
    // kind) adds readability, not coverage: what it misses is no gap.
    const needed = this.required(sub).some((n) => n.group === group && n.conn === conn);
    let phase: Phase;
    let since: number;
    if (boundary !== undefined) {
      // Authenticated (or retried) replay of a REQ whose first baseline never got verified
      // coverage: catch up from that baseline's boundary, with the margin. At an outside relay
      // nothing was read before the boundary, and what is older is not to ring.
      phase = "catchup";
      // A relay that showed messages without a sign-in may have more since then, if it has not shown
      // that again before the sign-in: then what is older than the boundary is a `gap` (`#missed`).
      cp = Math.min(boundary, openly ?? boundary);
      since = group === "dm" ? cp - TWO_DAYS - M : cp - (this.#outside ? 0 : M);
    } else if (cp === undefined) {
      phase = "baseline";
      since = group === "dm" ? now - TWO_DAYS - M : now;
      if (conn === "priv") {
        effects.push(() => store.initCheckpoint(sub.id, this.url, group, "priv-b", now));
      }
      if (needed && sub.created_at < now - M) {
        // An older subscription without a checkpoint on this REQ (its first REQ never
        // reached EOSE, or the REQ is new): events before now are not covered.
        effects.push(() => store.setGap(sub.id, Math.max(sub.created_at, now - R), now));
      }
    } else {
      phase = "catchup";
      since = group === "dm" ? cp - TWO_DAYS - M : cp - M;
      if (this.#outside && group === "public") {
        // What is older than the wish to have this relay read is not to ring, now as at first.
        since = Math.max(
          since,
          store.getCheckpoint(sub.id, this.url, group, `${conn}-b`) ?? sub.created_at,
        );
      }
    }
    if (phase === "catchup") {
      const floor = now - R + M;
      if (since < floor) {
        if (needed) {
          const from = since;
          effects.push(() => store.setGap(sub.id, from, floor));
        }
        since = floor;
      }
    }
    if (
      boundary !== undefined &&
      group === "dm" &&
      // There it is told message by message (`#missed`).
      !this.#outside?.person &&
      (claimed || boundary < now - M)
    ) {
      // Gift wraps the relay withheld since the boundary (a challenge that came late, failed
      // or was never answered, or a REQ that never reached EOSE) cannot be told from older
      // ones (their dates are randomised): the window is not covered. Reported when the
      // boundary is older than the margin, whatever the socket's standing and whether or not
      // an EOSE committed before the challenge, and at any age once unverified coverage was
      // claimed since it (the relay answered without the events it withheld).
      const b = boundary;
      effects.push(() => store.setGap(sub.id, b, now));
    }
    return {
      since,
      phase,
      frozen: cp,
      boundary:
        boundary === undefined
          ? undefined
          : Math.max(boundary - (this.#outside ? 0 : M), sub.created_at),
      effects,
    };
  }

  /**
   * Packs planned requests into wires, one filter group per wire. `cap`: units per wire, the
   * learned truncation cap of each group (`true`), none (`false`), or this number.
   */
  #pack(conn: Role, items: readonly Planned[], cap: boolean | number): PackedWire<Planned>[] {
    return this.#packEntries(
      conn,
      items.map((p) => ({ ...this.#entry(p), group: p.group })),
      cap,
    );
  }

  #packEntries<T>(
    conn: Role,
    items: readonly (PlanEntry<T> & { group: FilterGroup })[],
    cap: boolean | number,
  ): PackedWire<T>[] {
    const lim = this.#limits(conn);
    const prefix = conn === "anon" ? "ra:" : "rp:";
    const out: PackedWire<T>[] = [];
    for (const group of BOTH) {
      const entries = items.filter((p) => p.group === group);
      if (entries.length === 0) {
        continue;
      }
      const base = this.#seq + out.length;
      out.push(
        ...pack(entries, {
          maxPubkeysPerFilter: this.#d.config.reqPlanning.maxPubkeysPerFilter,
          maxFilters: lim.maxFilters,
          maxMessageLength: lim.maxMessageLength,
          maxUnitsPerWire:
            typeof cap === "number" ? cap : cap ? this.#softCaps[conn].get(group) : undefined,
          spareBytesPerFilter: PAGE_BYTES,
          idFor: (i) => `${prefix}${base + i + 1}`,
        }),
      );
    }
    return out;
  }

  /** Move intents for the live members of wires being retired. */
  #movesOf(wires: readonly Wire[], now: number, trust: ReqState["trust"]): Planned[] {
    const out: Planned[] = [];
    for (const w of wires) {
      for (const m of this.#live(w)) {
        const sub = this.#subs.get(m.subId);
        if (sub) {
          out.push(
            this.#plan(
              { key: m.key, subId: m.subId, group: m.group, move: m },
              sub,
              m.kinds,
              now,
              trust,
            ),
          );
        }
      }
    }
    return out;
  }

  /**
   * Sends what is queued for one connection (rx-nostr `batch()`): new logical REQs go to new
   * wires; open wires are left alone unless all their live members are being re-sent anyway
   * (always retired: their slots are for those re-sends), they break the current limits or
   * dead entries dominate (retired when all their members fit), or the budget is short
   * (compaction: retire the wires with the fewest live members and re-plan those members
   * first, only if that really places more waiting REQs, or lowers the open count while over
   * the budget). What does not fit stays queued for the next flush.
   */
  #flush(conn: Role): void {
    clearTimeout(this.#flushTimers[conn]);
    this.#flushTimers[conn] = undefined;
    const c = this.#conn(conn);
    if (this.#stopped || !c.ready || this.#outside?.patience.waits) {
      return;
    }
    const pend = this.#pending[conn];
    if (this.#full(conn)) {
      this.#noteUnplaced(conn);
      return;
    }
    const now = this.#d.now();
    const trust: ReqState["trust"] = conn === "anon" ? "auth" : this.#privTrust();
    const sends: Planned[] = [];
    for (const [key, it] of pend) {
      if (this.#leftAlone(it)) {
        continue;
      }
      const sub = this.#subs.get(it.subId);
      const kinds = sub && this.#kindsFor(sub, it.group, conn);
      if (!sub || !kinds) {
        pend.delete(key);
        continue;
      }
      sends.push(this.#plan(it, sub, kinds, now, trust));
    }
    if (this.#outside) {
      // Whoever was watched before comes before those who wait for a place.
      sends.sort((a, b) => Number(this.#placed.has(b.key)) - Number(this.#placed.has(a.key)));
    }
    const open = this.#openWires(conn);
    const lim = this.#limits(conn);
    const B = Math.max(0, this.#budget(conn).wires - this.#keptForRetry(conn));
    const displaced = new Set(sends.map((p) => p.key));
    // Retired in any case: every live member is being re-sent (AUTH OK, retries).
    const mandatory = new Set(
      open.filter((w) => {
        const live = this.#live(w);
        return live.length > 0 && live.every((m) => displaced.has(m.key));
      }),
    );
    // Retired when all their members fit: they break the limits, or dead entries dominate.
    const optional = open.filter(
      (w) => !mandatory.has(w) && this.#movable(w) && (this.#violates(w, lim) || this.#rebuild(w)),
    );
    // The learned split cap applies only while everything fits the budget with it.
    let soft: boolean = this.#softCaps[conn].size > 0;
    if (soft) {
      const all = [...this.#movesOf(optional, now, trust), ...sends];
      const keptN = open.length - mandatory.size - optional.length;
      if (keptN + this.#pack(conn, all, true).length > B) {
        soft = false;
        if (keptN + this.#pack(conn, all, false).length <= B) {
          this.#d.logger.warn("relay split cap ignored (subscription limit)", {
            relay: this.#label,
            conn,
          });
        }
      }
    }
    const packFn = (es: readonly PlanEntry<Planned>[]) =>
      this.#pack(
        conn,
        es.map((e) => e.ref),
        soft,
      );
    /** The real placement with `set` retired besides the mandatory wires. */
    const evaluate = (set: ReadonlySet<Wire>) => {
      const retired = new Set([...mandatory, ...set]);
      const kept = open.filter((w) => !retired.has(w));
      const on = new Set([...retired].flatMap((w) => this.#live(w).map((m) => m.key)));
      // Members of retired wires first (a subscribed member never loses its REQ because of a
      // newcomer), then intents in arrival order.
      const moves = this.#movesOf([...set], now, trust).filter((p) => !displaced.has(p.key));
      const rest = [...sends.filter((p) => on.has(p.key)), ...sends.filter((p) => !on.has(p.key))];
      const r = place(
        moves.map((p) => this.#entry(p)),
        rest.map((p) => this.#entry(p)),
        Math.max(0, B - kept.length),
        packFn,
      );
      return r.placed < 0
        ? undefined
        : { retired, wires: r.wires, placed: r.placed, total: kept.length + r.wires.length };
    };
    const full = (e: { placed: number; total: number }) =>
      e.placed === sends.length && e.total <= B;
    let best =
      (optional.length > 0 ? evaluate(new Set(optional)) : undefined) ??
      (evaluate(new Set()) as NonNullable<ReturnType<typeof evaluate>>);
    if (!full(best)) {
      // Compaction: add victims in order; keep the shortest run that does strictly better.
      const run = new Set([...best.retired].filter((w) => !mandatory.has(w)));
      const candidates = open
        .filter((w) => !mandatory.has(w) && !run.has(w) && this.#movable(w) && this.#hasRoom(w))
        .map((w) => {
          const live = this.#live(w).length;
          return { w, live, dead: w.members.length - live, seq: w.seq };
        });
      for (const { w } of victimOrder(candidates)) {
        run.add(w);
        const e = evaluate(run);
        if (
          e &&
          (e.placed > best.placed ||
            (e.placed === best.placed && best.total > B && e.total < best.total))
        ) {
          best = e;
          if (full(best)) {
            break;
          }
        }
      }
    }
    // Live members of mandatory wires before the send: those not placed lose their attempt
    // (their wire is closed) and wait in the queue.
    const left = [...mandatory].flatMap((w) => this.#live(w));
    this.#send(conn, [...best.retired], best.wires, now, trust);
    for (const m of left) {
      if (this.#reqs.get(m.key) === m) {
        this.#reqs.delete(m.key);
      }
    }
    // A wire that lost its last live member to this flush is closed.
    for (const w of this.#openWires(conn)) {
      if (this.#live(w).length === 0) {
        this.#closeWire(w);
      }
    }
    this.#noteUnplaced(conn);
  }

  /** Whether an outside relay is not to be asked this now, because it refused messages. */
  #leftAlone(it: Intent): boolean {
    return it.group === "dm" && this.#messages.waits;
  }

  #noteUnplaced(conn: Role): void {
    const n = [...this.#pending[conn].values()].filter((it) => !this.#leftAlone(it)).length;
    // At an outside relay somebody may wait for weeks: said once, and again when it is over.
    const news = this.#outside
      ? n > 0 !== this.#unplaced[conn] > 0
      : n > 0 && n !== this.#unplaced[conn];
    if (news) {
      this.#d.logger.warn("relay REQs not placed (subscription limit)", {
        relay: this.#label,
        conn,
        count: n,
      });
    }
    this.#unplaced[conn] = n;
  }

  /**
   * Whether re-packing an open wire could make room for somebody. At an attached relay it is
   * always tried; an outside one may have thousands waiting, and each of them would cost a look at
   * all who are watched.
   */
  #hasRoom(w: Wire): boolean {
    if (!this.#outside || this.#live(w).length < w.members.length) {
      return true;
    }
    const { maxFilters, maxMessageLength } = this.#limits(w.conn);
    const { maxPubkeysPerFilter } = this.#d.config.reqPlanning;
    const people = w.filters.reduce((n, f) => n + f.pubkeys.size, 0);
    // A filter with one pubkey takes less than two hundred bytes.
    return (
      people < maxFilters * maxPubkeysPerFilter &&
      w.bytes + PAGE_BYTES * w.filters.length + 200 <= maxMessageLength
    );
  }

  /** Whether an outside relay has no place left, and none could be made: a flush would do nothing. */
  #full(conn: Role): boolean {
    const open = this.#openWires(conn);
    const lim = this.#limits(conn);
    return (
      this.#outside !== undefined &&
      open.length === this.#budget(conn).wires &&
      open.every((w) => !this.#hasRoom(w) && !this.#violates(w, lim)) &&
      ![...this.#pending[conn].keys()].some((key) => this.#reqs.get(key)?.wire.open)
    );
  }

  #entry(p: Planned): PlanEntry<Planned> {
    return { ref: p, pubkey: p.sub.pubkey, kinds: p.kinds, since: p.since };
  }

  /**
   * Retires wires (CLOSE first: break-before-make keeps the open count within the budget)
   * and sends the planned ones; each placed request becomes the current attempt of its key.
   * If the socket refuses a send, the rest stays queued.
   */
  #send(
    conn: Role,
    retire: readonly Wire[],
    plan: readonly PackedWire<Planned>[],
    now: number,
    trust: ReqState["trust"],
  ): void {
    const c = this.#conn(conn);
    for (const w of retire) {
      this.#closeWire(w);
    }
    if (conn === "anon") {
      const { wires } = this.#budget(conn);
      this.#posts.makeRoom(wires - this.#openWires(conn).length - plan.length);
    }
    const pend = this.#pending[conn];
    for (const pw of plan) {
      const filters = pw.filters.map((f) => ({ kinds: f.kinds, "#p": f.pubkeys, since: f.since }));
      if (!c.req(pw.id, filters)) {
        break;
      }
      const group = (pw.filters[0] as { entries: Planned[] }).entries[0]?.group ?? "public";
      const wire: Wire = {
        id: pw.id,
        conn,
        group,
        gen: c.generation,
        sentAt: now,
        seq: ++this.#wireSeq,
        leftAt: undefined,
        bytes: reqBytes(pw.id, filters),
        filters: pw.filters.map((f) => ({
          kinds: f.kinds,
          pubkeys: new Set(f.pubkeys),
          since: f.since,
        })),
        members: [],
        tally: newTally(pw.filters.length),
        eose: false,
        paging: undefined,
        open: true,
        settled: false,
        timer: undefined,
      };
      this.#seq = Math.max(this.#seq, Number(pw.id.slice(3)));
      this.#wires.set(pw.id, wire);
      this.#capture?.push(wire);
      for (const f of pw.filters) {
        for (const p of f.entries) {
          wire.members.push(this.#attempt(p, wire, now, trust));
          if (!p.carry) {
            // A carried move keeps a queued re-send of its key (e.g. a retry): it still runs.
            pend.delete(p.key);
          }
        }
      }
      this.#limitTime(wire, () => this.#onNoAnswer(wire));
    }
  }

  /** Makes a placed request the current attempt of its key. */
  #attempt(p: Planned, wire: Wire, now: number, trust: ReqState["trust"]): ReqState {
    const c = this.#conn(wire.conn);
    const m = p.carry ? p.move : undefined;
    if (!m) {
      for (const e of p.effects) {
        e();
      }
      // A re-send replaces any backoff retry (as a retry always did).
      clearTimeout(this.#retryTimers.get(p.key));
      this.#retryTimers.delete(p.key);
    }
    const state: ReqState = {
      key: p.key,
      subId: p.sub.id,
      pubkey: p.sub.pubkey,
      group: p.group,
      conn: wire.conn,
      kinds: p.kinds,
      wire,
      gen: m ? m.gen : c.generation,
      lineage: m ? m.lineage : ++this.#lineage,
      trust: m ? m.trust : trust,
      epoch: m ? m.epoch : c.authEpoch,
      boundary: p.boundary,
      phase: p.phase,
      reqPhase: p.phase,
      frozen: p.frozen,
      since: p.since,
      sentAt: m ? m.sentAt : now,
      eose: false,
      eoseReceived: false,
      delivered: p.delivered,
      missedSince: undefined,
      failed: m ? m.failed : false,
      covered: false,
      advanced: false,
      needed: this.required(p.sub).some((n) => n.group === p.group && n.conn === wire.conn),
      closed: null,
    };
    this.#reqs.set(p.key, state);
    if (this.#outside) {
      this.#placed.add(p.key);
    }
    return state;
  }

  /** CLOSEs a wire we no longer need (its members are dead or moved). */
  #closeWire(w: Wire): void {
    clearTimeout(w.timer);
    if (w.paging) {
      this.#endPages(w.paging);
    }
    if (w.open && w.gen === this.#conn(w.conn).generation) {
      this.#conn(w.conn).close(w.id);
    }
    w.open = false;
    w.settled = true;
    this.#wires.delete(w.id);
  }

  /** A wire with neither EOSE nor CLOSED in time has failed: re-send its members. */
  #onNoAnswer(w: Wire): void {
    if (this.#stopped || !w.open || w.eose || this.#wires.get(w.id) !== w) {
      return;
    }
    w.settled = true;
    this.#d.metrics.inc("nostr_push_req_timeouts_total", { relay: this.#label });
    let resend = false;
    for (const m of this.#live(w)) {
      if (this.#retryTimers.has(m.key)) {
        // Waiting on its backoff (a failed commit or a CLOSED): not re-sent ahead of it.
        continue;
      }
      if (this.#noAnswer.has(m.key)) {
        // Consecutive silence: back off, so a relay that drops REQs cannot cause a hot loop.
        this.#scheduleRetry(m.key);
      } else {
        this.#noAnswer.add(m.key);
        this.#enqueue({ key: m.key, subId: m.subId, group: m.group });
        resend = true;
      }
    }
    if (resend) {
      this.#schedule(w.conn);
    }
  }

  /** Retries a logical REQ with backoff: reqTimeout · 2^n, at most 10 minutes. */
  #scheduleRetry(key: string): void {
    const n = this.#closedRetries.get(key) ?? 0;
    this.#closedRetries.set(key, n + 1);
    const delay = Math.min(600, this.#d.config.timing.reqTimeoutSeconds * 2 ** n);
    clearTimeout(this.#retryTimers.get(key));
    const t = setTimeout(() => {
      this.#retryTimers.delete(key);
      this.#retry(key);
    }, delay * 1000);
    t.unref();
    this.#retryTimers.set(key, t);
  }

  /** Re-sends a logical REQ (catch-up from its own checkpoint). */
  #retry(key: string): void {
    const { group, conn, subId } = parseKey(key);
    if (this.#stopped || !this.#subs.has(subId) || !this.#conn(conn).ready) {
      return;
    }
    this.#enqueue({ key, subId, group });
    this.#schedule(conn);
  }

  /** Serialises work per subscription so commits happen in arrival order. */
  #chain(subId: string, fn: () => Promise<unknown> | unknown): Promise<unknown> {
    const prev = this.#chains.get(subId) ?? Promise.resolve();
    const next = prev.then(fn, fn).catch((e: unknown) => {
      this.#d.logger.error("event processing failed", { sub: subId, error: e });
    });
    this.#chains.set(subId, next);
    void next.then(() => {
      if (this.#chains.get(subId) === next) {
        this.#chains.delete(subId);
      }
    });
    return next;
  }

  // ---------------------------------------------------------------- relay messages

  /** True if the event answers an open question and its signature holds. */
  #onEvent(conn: Role, reqId: string, raw: unknown): boolean {
    if (this.#outside) {
      this.#d.metrics.inc("nostr_push_outside_events_received_total");
    }
    if (reqId.startsWith("ls:")) {
      const asked = conn === "anon" && this.#lists.onEvent(reqId, raw) === true;
      if (asked) {
        this.#answeredAt = performance.now();
      }
      return asked;
    }
    if (reqId.startsWith("lk:")) {
      // Anonymous-read lookups count only on the anonymous socket they were sent on.
      if (conn === "anon") {
        this.#lookups.onEvent(reqId, raw);
      }
      return false;
    }
    if (PostReader.owns(reqId)) {
      return this.#onPost(reqId, raw);
    }
    const page = this.#pages.find((p) => p.id === reqId);
    const w = page?.wire ?? this.#wires.get(reqId);
    if (!w || w.conn !== conn || w.gen !== this.#conn(conn).generation || !w.open) {
      if (this.#outside) {
        this.#dropped("unasked");
      }
      return false;
    }
    const live = this.#live(w);
    if (live.length === 0 && w.eose) {
      return false;
    }
    if (this.#outside && !asksFor(w, raw)) {
      this.#dropped("unasked");
      return false;
    }
    if (!this.#holds(raw)) {
      return false;
    }
    const event = raw;
    const tagged = new Set(event.tags.filter((t) => t[0] === "p").map((t) => t[1]));
    const replay = page !== undefined || !w.eose;
    if (replay) {
      count(page?.tally ?? w.tally, w.filters, event, tagged);
    }
    const receivedAt = this.#d.now();
    if (this.#outside && replay && event.created_at <= w.sentAt) {
      // Not for a new one: a relay that lost our question would never be asked again.
      this.#answeredAt = performance.now();
    }
    for (const m of live) {
      // The member's own filter: what its own REQ would have returned.
      if (
        !m.kinds.includes(event.kind) ||
        !tagged.has(m.pubkey) ||
        event.created_at < m.since ||
        !this.#subs.has(m.subId)
      ) {
        continue;
      }
      this.#deliver(m, event, receivedAt, replay);
    }
    return replay;
  }

  #holds(raw: unknown): raw is NostrEvent {
    if (this.#d.verifier.holds(raw)) {
      return true;
    }
    this.#d.metrics.inc("nostr_push_invalid_events_total", { relay: this.#label });
    if (this.#outside) {
      this.#dropped("invalid");
    }
    return false;
  }

  /** A post of somebody whom a user named. */
  #onPost(reqId: string, raw: unknown): boolean {
    if (!this.#posts.asksFor(reqId, raw)) {
      if (this.#outside) {
        this.#dropped("unasked");
      }
      return false;
    }
    const replay = this.#holds(raw) && this.#posts.onEvent(reqId, raw);
    if (this.#outside && replay) {
      this.#answeredAt = performance.now();
    }
    return replay;
  }

  /** Today's per-REQ event handling, for one member. */
  #deliver(r: ReqState, event: NostrEvent, receivedAt: number, replay: boolean): void {
    const conn = r.conn;
    if (r.group === "dm") {
      r.delivered = true;
    }
    // Phase as of arrival: events before EOSE, and older ones asked on for, belong to the replay;
    // what the wire brings meanwhile is new. Replaying from a first baseline boundary, what may
    // predate its cutoff is baseline.
    let phase: Phase = replay ? r.phase : "live";
    if (phase === "catchup" && this.#mayPredate(r, event)) {
      phase = "baseline";
    }
    const subId = r.subId;
    const person = this.#outside?.person;
    void this.#chain(subId, async () => {
      const current = this.#subs.get(subId);
      if (!current || this.#stopped) {
        return;
      }
      const ctx = {
        sub: current,
        relay: this.url,
        group: r.group,
        conn: person ? ("user" as const) : conn,
        ...(person ? { isPublic: person.isPublic } : {}),
        // Checked when the queued work runs: the attempt must still be current and open,
        // and after a failed commit the checkpoint stays frozen.
        primary: () => this.#advanceRole(r),
        phase,
        checkpoint: r.frozen,
        receivedAt,
      };
      const fail = () => {
        // Keep the checkpoint frozen and replay from it shortly: the attempt's own (or, after a
        // carried move, its successor's). A result of a superseded attempt changes nothing.
        const cur = this.#reqs.get(r.key);
        const first = !r.failed && !(cur?.lineage === r.lineage && cur.failed);
        r.failed = true;
        if (cur && cur.lineage === r.lineage) {
          cur.failed = true;
          if (first) {
            this.#scheduleRetry(r.key);
          }
        }
      };
      try {
        const outcome = await this.#d.intake.process(ctx, event);
        if (outcome === "deferred") {
          fail();
        } else if (outcome === "baseline" && r.group === "dm") {
          this.#missed(r, event);
        }
      } catch (e) {
        fail();
        throw e;
      }
    });
  }

  /**
   * Whether an event of a replay from a first baseline boundary may have been there before it. A gift
   * wrap may be dated two days too early, never too late. Elsewhere than on a person's connection each
   * one is taken for old: the boundary is a moment ago there, or a `gap` says otherwise.
   */
  #mayPredate(r: ReqState, event: NostrEvent): boolean {
    if (r.boundary === undefined) {
      return false;
    }
    if (event.kind === KIND.sealedGiftWrap && !this.#outside?.person) {
      return true;
    }
    return event.created_at < r.boundary;
  }

  /**
   * A message was taken for read, since it was there when the relay was first asked. It may be new all the
   * same: if a person's first sign-in was not a matter of a moment, it may have come meanwhile, and if
   * another relay has not brought what it got lately, it does not ring from there any more either.
   */
  #missed(r: ReqState, event: NostrEvent): void {
    const { frozen = r.sentAt, sentAt } = r;
    const late = this.#outside?.person !== undefined && sentAt - frozen > A_MOMENT;
    r.missedSince ??= Math.min(late ? frozen : Number.POSITIVE_INFINITY, this.#d.owed(r.subId));
    const early = event.kind === KIND.sealedGiftWrap ? TWO_DAYS : 0;
    if (event.created_at >= r.missedSince - early) {
      this.#d.store.setGap(r.subId, r.missedSince, sentAt);
      r.missedSince = Number.POSITIVE_INFINITY;
    }
  }

  #onEose(conn: Role, reqId: string): void {
    if (reqId.startsWith("ls:")) {
      if (conn === "anon") {
        this.#lists.onEose(reqId);
      }
      return;
    }
    if (reqId.startsWith("lk:")) {
      if (conn === "anon") {
        this.#lookups.onEose(reqId);
      }
      return;
    }
    if (PostReader.owns(reqId)) {
      this.#posts.onEose(reqId);
      return;
    }
    const c = this.#conn(conn);
    const probe = this.#probes.find((p) => p.id === reqId && p.conn === conn);
    if (probe) {
      this.#probes = this.#probes.filter((p) => p !== probe);
      c.close(reqId);
      this.#askOn();
      if (probe.gen !== c.generation) {
        return;
      }
      this.liveAt[conn] = Math.max(this.liveAt[conn], this.#d.now());
      // Quiet but healthy: advance the checkpoints of this connection's live, caught-up,
      // unfailed attempts (sent on this socket before the probe) to the probe's send time.
      if (this.#outside) {
        if (probe.sentAt - this.#keptAt < OUTSIDE_CHECKPOINT) {
          return;
        }
        this.#keptAt = probe.sentAt;
      }
      if (conn === "anon") {
        this.#posts.readUpTo(probe.sentAt);
      }
      this.#advance(
        [...this.#reqs.values()].filter(
          (r) =>
            r.conn === conn &&
            r.gen === probe.gen &&
            (r.covered || this.#openly(r)) &&
            !r.failed &&
            r.closed === null &&
            r.sentAt <= probe.sentAt,
        ),
        () => probe.sentAt,
        (r) => (r.covered ? this.#advanceRole(r) : false),
      );
      return;
    }
    const page = this.#pages.find((p) => p.id === reqId);
    if (page) {
      if (page.wire.conn === conn) {
        this.#onPage(page);
      }
      return;
    }
    const w = this.#wires.get(reqId);
    if (!w || w.conn !== conn || w.gen !== c.generation || !w.open || w.eose) {
      return;
    }
    clearTimeout(w.timer);
    w.eose = true;
    w.settled = true;
    if (w.group === "dm") {
      this.#messages.answered();
    }
    if (
      this.#nip11Fetching &&
      wireUnits(this.#unitFilters(w)) >= 2 &&
      this.#capEvidence.length < MAX_CAP_EVIDENCE
    ) {
      this.#capEvidence.push(w);
    }
    if (isCut(w.tally, this.#limits(conn).truncationCap)) {
      // The relay may have left older results out: the EOSE covers nobody yet.
      this.#d.metrics.inc("nostr_push_req_truncated_total", {
        relay: this.#label,
        kind: wireUnits(this.#unitFilters(w)) >= 2 ? "merged" : "single",
      });
      w.paging = {
        wire: w,
        id: undefined,
        since: this.#d.now(),
        asked: 0,
        until: further([], w.tally) ?? [],
        tally: w.tally,
        spent: false,
        timer: undefined,
      };
      this.#pages.push(w.paging);
      this.#askOn();
      return;
    }
    this.#membersEose(this.#live(w));
  }

  // ---------------------------------------------------------------- asking on

  #openPages(conn: Role): number {
    const others = conn === "anon" ? this.#posts.openPages : 0;
    return others + this.#pages.filter((p) => p.id !== undefined && p.wire.conn === conn).length;
  }

  /**
   * Whether one more page may be asked for: on the anonymous connection from the places of the
   * lookups, of which one is left to them if there are more; on the privileged one there is only the
   * liveness probe's, so they take turns.
   */
  #roomForPage(conn: Role): boolean {
    const open = this.#openPages(conn);
    if (conn === "anon") {
      const { lookups } = this.#budget(conn);
      const most = this.#outside ? lookups : Math.max(1, lookups - 1);
      return open < most && open + this.#lookups.open < lookups;
    }
    const others =
      this.#openWires(conn).length + this.#probes.filter((p) => p.conn === conn).length;
    return open === 0 && others < this.#limits(conn).maxSubscriptions;
  }

  /**
   * Asks for the next page of each cut answer, as far as there is room, and splits what no further page
   * would end: both are new questions, so neither is done while an outside relay is left alone.
   */
  #askOn(): void {
    if (this.#outside?.patience.waits) {
      return;
    }
    for (const p of this.#pages.filter((o) => o.spent && o.wire.open)) {
      this.#settlePages(p, false);
    }
    for (const p of this.#pages) {
      const { conn, filters, open } = p.wire;
      if (p.id !== undefined || !open || this.#stopped || !this.#roomForPage(conn)) {
        continue;
      }
      p.id = `pg:${++this.#pageSeq}`;
      p.asked++;
      p.tally = newTally(filters.length);
      this.#d.metrics.inc("nostr_push_req_pages_total", { relay: this.#label });
      this.#conn(conn).req(
        p.id,
        this.#filtersOf(p.wire).map((f, i) => {
          const until = p.until[i];
          return until === undefined ? f : { ...f, until };
        }),
      );
      this.#limitTime(p, () => this.#pageFailed(p));
    }
    this.#posts.askOn();
  }

  #onPage(p: Paging): void {
    const w = p.wire;
    this.#closePage(p);
    this.liveAt[w.conn] = Math.max(this.liveAt[w.conn], this.#d.now());
    w.tally = p.tally;
    const cut = isCut(p.tally, this.#limits(w.conn).truncationCap);
    const next = further(p.until, p.tally);
    p.until = next ?? p.until;
    if (!cut) {
      this.#settlePages(p, true);
    } else {
      p.spent = !next || p.asked >= MAX_PAGES;
    }
    this.#askOn();
    this.#lookups.pump();
  }

  /** The wire covers its members now, unless they had to be moved for the rest. */
  #settlePages(p: Paging, complete: boolean): void {
    this.#endPages(p);
    if (complete || !this.#splitOrGap(p.wire, p.until)) {
      this.#membersEose(this.#live(p.wire));
    }
  }

  /** No answer, or a refusal: its people are asked for anew, after a pause, from where they were. */
  #pageFailed(p: Paging): void {
    this.#closePage(p);
    this.#pages = this.#pages.filter((o) => o !== p);
    // `wire.paging` stays: what the wire brings meanwhile must not move a checkpoint.
    for (const m of this.#live(p.wire)) {
      if (!this.#retryTimers.has(m.key)) {
        this.#scheduleRetry(m.key);
      }
    }
    this.#askOn();
    this.#lookups.pump();
  }

  #closePage(p: Paging): void {
    clearTimeout(p.timer);
    if (p.id !== undefined && p.wire.gen === this.#conn(p.wire.conn).generation) {
      this.#conn(p.wire.conn).close(p.id);
    }
    p.id = undefined;
  }

  #endPages(p: Paging): void {
    this.#closePage(p);
    this.#pages = this.#pages.filter((o) => o !== p);
    p.wire.paging = undefined;
  }

  /**
   * What is left when asking on did not reach the end: a wire of several units is split. Without
   * room for that it covers its members, with what lies before `until` as their gap (an optional
   * REQ's misses are no gap, as in `#compute`). True if the members were moved.
   */
  #splitOrGap(w: Wire, until: readonly (number | undefined)[]): boolean {
    // Units: the separate per-subscription REQs the wire merges (kinds, pubkey).
    const n = wireUnits(this.#unitFilters(w));
    if (n >= 2) {
      const soft = Math.max(1, Math.floor(n / 2));
      const caps = this.#softCaps[w.conn];
      caps.set(w.group, Math.min(caps.get(w.group) ?? soft, soft));
      this.#d.logger.info("relay REQ truncated, splitting", {
        relay: this.#label,
        conn: w.conn,
        count: n,
      });
      if (this.#split(w, n)) {
        return true;
      }
    }
    for (const m of this.#live(w)) {
      if (m.needed && m.reqPhase === "catchup" && m.frozen !== undefined) {
        const reached = w.filters.flatMap((f, i) =>
          f.pubkeys.has(m.pubkey) && f.kinds.join() === m.kinds.join()
            ? [until[i] ?? m.sentAt]
            : [],
        );
        const end = Math.min(m.sentAt, Math.max(...reached));
        if (end >= m.frozen) {
          this.#d.store.setGap(m.subId, m.frozen, end);
        }
      }
    }
    return false;
  }

  /** Today's per-REQ EOSE handling, for the members of a wire. */
  #membersEose(members: ReqState[]): void {
    for (const r of members) {
      r.eoseReceived = true;
    }
    this.#advance(
      members,
      (r) => r.sentAt,
      (r) => (this.#reqs.get(r.key) === r ? this.#advanceRole(r) : undefined),
      (due) => {
        for (const { r, role } of due) {
          if (role) {
            r.covered = true;
            r.advanced = true;
            this.#closedRetries.delete(r.key);
            this.#noAnswer.delete(r.key);
          }
          r.eose = true;
          r.phase = "live";
        }
        // The wire may now be movable: place what waited for room.
        const conn = due[0]?.r.conn;
        if (conn && this.#needsFlush(conn)) {
          this.#schedule(conn);
        }
      },
    );
  }

  /**
   * Moves the checkpoints of attempts on, each only after all preceding results have committed, and
   * only where `roleOf` names one: false proves no coverage, `undefined` is no longer of interest.
   * At an outside relay a wire can carry a thousand people, nearly all with nothing queued: they
   * share one transaction, since each one waits for the disk.
   */
  #advance(
    attempts: ReqState[],
    to: (r: ReqState) => number,
    roleOf: (r: ReqState) => ConnRole | false | undefined,
    done: (due: { r: ReqState; role: ConnRole | false }[]) => void = () => {},
  ): void {
    const { store, logger } = this.#d;
    const commit = (some: ReqState[]) => {
      const due = some.flatMap((r) => {
        const role = roleOf(r);
        return role === undefined ? [] : [{ r, role }];
      });
      store.advanceCheckpoints(
        this.url,
        due.flatMap(({ r, role }) => {
          const conn = role || (this.#openly(r) && "priv-u");
          return conn ? [{ subId: r.subId, grp: r.group, conn, ts: to(r) }] : [];
        }),
      );
      done(due);
    };
    const quiet = new Set(this.#outside ? attempts.filter((r) => !this.#chains.has(r.subId)) : []);
    try {
      commit([...quiet]);
    } catch (e) {
      logger.error("event processing failed", { count: quiet.size, error: e });
    }
    for (const r of attempts) {
      if (!quiet.has(r)) {
        void this.#chain(r.subId, () => commit([r]));
      }
    }
  }

  /**
   * Moves a truncated wire's live members (no EOSE yet: carried over) into smaller wires at
   * once: under the learned per-wire cap if that fits the budget, else in halves of this wire's
   * `units`. False if not even two wires fit.
   */
  #split(w: Wire, units: number): boolean {
    const conn = w.conn;
    const now = this.#d.now();
    const trust: ReqState["trust"] = conn === "anon" ? "auth" : this.#privTrust();
    const moves = this.#movesOf([w], now, trust);
    if (moves.length === 0) {
      this.#closeWire(w);
      return true;
    }
    const room = this.#budget(conn).wires - this.#openWires(conn).filter((x) => x !== w).length;
    let plan = this.#pack(conn, moves, true);
    if (plan.length > room) {
      // The lowest cap ever learned may need more wires than there is room for: halves.
      plan = this.#pack(conn, moves, Math.max(1, Math.ceil(units / 2)));
    }
    if (plan.length > room) {
      return false;
    }
    this.#send(conn, [w], plan, now, trust);
    return true;
  }

  /** `retry`: one question for other people's posts has made room for this one. */
  #onClosed(conn: Role, reqId: string, message: string, retry = false): void {
    if (reqId.startsWith("ls:")) {
      if (conn === "anon") {
        this.#lists.onClosed(reqId);
      }
      return;
    }
    if (reqId.startsWith("lk:")) {
      if (conn === "anon") {
        this.#lookups.onClosed(reqId, message);
      }
      return;
    }
    const page = this.#pages.find((p) => p.id === reqId);
    if (page) {
      if (page.wire.conn === conn) {
        this.#pageFailed(page);
      }
      return;
    }
    const probe = this.#probes.find((p) => p.id === reqId && p.conn === conn);
    if (probe) {
      // Any CLOSED is an answer: the socket is alive (a gated relay answers the anonymous
      // probe with `auth-required:`). It proves nothing about coverage, so no checkpoint moves.
      this.#probes = this.#probes.filter((p) => p !== probe);
      if (probe.gen === this.#conn(conn).generation) {
        this.liveAt[conn] = Math.max(this.liveAt[conn], this.#d.now());
      }
      return;
    }
    const w = this.#wires.get(reqId);
    if (!w || w.conn !== conn || !w.open) {
      return;
    }
    clearTimeout(w.timer);
    const live = this.#live(w);
    // Accepted before this refusal: what is open besides it.
    const learned = !retry && isSubscriptionLimitMessage(message) && this.#learnLimit(conn, w);
    w.open = false;
    w.settled = true;
    this.#wires.delete(reqId);
    for (const r of live) {
      r.closed = message || "closed";
    }
    const auth = message.startsWith("auth-required:");
    this.#d.metrics.inc("nostr_push_req_closed_total", {
      relay: this.#label,
      reason: auth ? "auth-required" : "other",
    });
    if (retry) {
      for (const r of live) {
        this.#enqueue({ key: r.key, subId: r.subId, group: r.group });
      }
      this.#schedule(conn);
      return;
    }
    if (learned) {
      // Refused for the relay's subscription count, now learned: re-plan at once.
      for (const r of live) {
        this.#enqueue({ key: r.key, subId: r.subId, group: r.group });
      }
      this.#capture = [];
      this.#flushNow(conn);
      this.#learnHold[conn] = this.#capture;
      this.#capture = undefined;
      return;
    }
    if (!auth && !this.priv.wantsSignIn(message)) {
      // rate-limited:, error:, … : retry with backoff (auth-required waits for a new AUTH).
      for (const r of live) {
        this.#scheduleRetry(r.key);
      }
    }
  }

  /** A NOTICE naming the subscription limit (strfry): the refused REQ is not identified. */
  #onNotice(conn: Role, message: string): void {
    if (!isSubscriptionLimitMessage(message) || !this.#learnLimit(conn, undefined)) {
      return;
    }
    // The refused wire gets no answer: its members follow the no-answer path. Anything now
    // over the lowered budget is compacted.
    this.#capture = [];
    this.#flushNow(conn);
    this.#learnHold[conn] = this.#capture;
    this.#capture = undefined;
  }

  /**
   * Lowers the connection's subscription limit to what the relay accepted (open wires,
   * probe, lookups and the question for lists, less the refused one), for the socket's
   * lifetime: only a strict decrease, only with another wire open, and once per burst (until
   * the wires sent after the last lowering have settled).
   */
  #learnLimit(conn: Role, refused: Wire | undefined): boolean {
    const hold = this.#learnHold[conn];
    if (hold?.some((w) => !w.settled)) {
      return false;
    }
    const c = this.#conn(conn);
    const wires = this.#openWires(conn).filter((w) => w !== refused).length;
    const others = refused === undefined ? wires - 1 : wires;
    if (others < 1) {
      return false;
    }
    const probes = this.#probes.filter((p) => p.conn === conn && p.gen === c.generation).length;
    const lookups =
      conn === "anon" ? this.#lookups.open + (this.#lists.open ? 1 : 0) + this.#posts.open : 0;
    const accepted = others + probes + lookups + this.#openPages(conn);
    if (accepted >= this.#limits(conn).maxSubscriptions) {
      return false;
    }
    this.#learned[conn] = accepted;
    this.#d.logger.warn("relay subscription limit learned", {
      relay: this.#label,
      conn,
      count: accepted,
    });
    return true;
  }

  #sendProbes(): void {
    const now = this.#d.now();
    const deadline = this.#d.config.timing.reqTimeoutSeconds;
    for (const c of ROLES) {
      const conn = this.#conn(c);
      const pending = this.#probes.filter((p) => p.conn === c);
      const overdue =
        this.#answering() === 0 &&
        pending.find((p) => p.gen === conn.generation && now - p.sentAt >= deadline);
      if (overdue) {
        // No EOSE in time: the socket is half-open or the relay stalled. Reconnect; the
        // REQs then catch up from their checkpoints.
        this.#d.metrics.inc("nostr_push_probe_timeouts_total", { relay: this.#label, conn: c });
        this.#d.logger.warn("relay probe timed out", { relay: this.#label, conn: c });
        this.#probes = this.#probes.filter((p) => p.conn !== c);
        conn.reconnect();
        continue;
      }
      if (!conn.ready) {
        continue;
      }
      if (this.#outside?.patience.waits) {
        for (const p of this.#pages) {
          // It is not for want of a place that these wait.
          p.since = now;
        }
        if (pending.length === 0) {
          this.#probes.push({ id: undefined, conn: c, gen: conn.generation, sentAt: now });
          conn.ping();
        }
        continue;
      }
      this.#askOn();
      for (const p of this.#pages) {
        // The relay takes fewer subscriptions than there are wires, and these cannot move meanwhile.
        if (p.wire.conn === c && p.asked === 0 && now - p.since >= NO_ROOM_FOR_PAGES) {
          this.#settlePages(p, false);
        }
      }
      // Safety net: place what still waits for room.
      if (this.#flushTimers[c] === undefined && this.#needsFlush(c)) {
        this.#flush(c);
      }
      if (c === "anon" && this.#noListsUntil > 0 && now >= this.#noListsUntil) {
        this.#noListsUntil = 0;
        this.#lists.ask();
      }
      if (c === "anon") {
        this.#posts.look();
      }
      if (
        pending.some((p) => p.gen === conn.generation) ||
        // It has the probe's place, and its answer is a sign of life as well.
        (c === "priv" && this.#openPages(c) > 0)
      ) {
        continue;
      }
      const id = `probe:${++this.#seq}`;
      this.#probes.push({ id, conn: c, gen: conn.generation, sentAt: now });
      conn.req(id, [{ kinds: [0], limit: 0 }]);
    }
  }

  /** Whether a ready connection has shown no sign of life for longer than a probe cycle. */
  stale(c: Role): boolean {
    const t = this.#d.config.timing;
    return (
      this.liveAt[c] > 0 &&
      this.#answering() === 0 &&
      this.#d.now() - this.liveAt[c] > t.probeIntervalSeconds + t.reqTimeoutSeconds + 1
    );
  }

  /**
   * Anonymous read of one event id on the unauthenticated connection: confirms that the
   * public may read it (GUIDE §1.6). At most the connection's lookup budget are open at once,
   * and the timeout counts from the lookup's send.
   */
  anonymousLookup(id: string): Promise<Answer> {
    return this.anon.ready ? this.#lookups.ask(id) : Promise.resolve(undefined);
  }

  /** Diagnostic state per enabled group, from every REQ the group needs on this relay. */
  groupStates(sub: SubscriptionRow): Partial<Record<Group, GroupState>> {
    const out: Partial<Record<Group, GroupState>> = {};
    if (this.#groups.get(sub.id)?.includes("post")) {
      out.post = this.#away("anon") ?? this.#posts.state(sub.id);
    }
    for (const need of this.required(sub)) {
      const s = this.#state(
        this.#reqs.get(this.#key(need.group, need.conn, sub.id)),
        need.conn,
        need.group,
        this.#unplaced[need.conn] > 0 &&
          this.#pending[need.conn].has(this.#key(need.group, need.conn, sub.id)),
      );
      const cur = out[need.group];
      // A group is covered only if every REQ it needs is; otherwise report the first gap.
      if (!cur || covers(need.group, cur.state)) {
        out[need.group] = s;
      }
    }
    return out;
  }

  /** Why nothing comes over a connection, if there is none. */
  #away(c: Role): GroupState | undefined {
    const conn = this.#conn(c);
    if (conn.refused) {
      return { state: "rejected", message: conn.refused };
    }
    if (conn.state === "disconnected" || conn.state === "connecting") {
      if (conn.signerWaits && this.#outside?.person) {
        return { state: "auth-required", message: this.#outside.person.signIn.message };
      }
      return this.#outside?.patience.state ?? { state: "disconnected", message: null };
    }
    return this.stale(c) ? { state: "disconnected", message: null } : undefined;
  }

  #state(r: ReqState | undefined, c: Role, group: FilterGroup, waits: boolean): GroupState {
    const conn = this.#conn(c);
    if (!r && group === "dm" && this.#messages.waits) {
      return this.#messages.state;
    }
    const away = this.#away(c);
    if (away) {
      return away;
    }
    if (c === "priv" && conn.state === "auth-failed" && !r?.delivered) {
      return { state: "auth-required", message: conn.authMessage };
    }
    if (!r) {
      return this.#outside && waits
        ? { state: "not-covered", message: NO_ROOM }
        : { state: "connected", message: null };
    }
    if (r.closed !== null) {
      const wanted = r.closed.startsWith("auth-required:") || this.priv.wantsSignIn(r.closed);
      return wanted && !r.delivered
        ? { state: "auth-required", message: r.closed }
        : { state: "rejected", message: r.closed };
    }
    if (group === "dm" && conn.unanswered && !r.delivered) {
      const mine = this.#d.config.owner !== undefined;
      return { state: "auth-required", message: mine ? NO_SIGNER : NO_SIGN_IN };
    }
    if (!r.eose || r.failed) {
      return { state: "subscribed", message: null };
    }
    if (!r.covered) {
      // EOSE arrived while a challenge was pending (or one came after it): the checkpoint is
      // frozen and the REQ is sent again after the AUTH's OK, so it is not caught up yet. A
      // relay that never answers the AUTH leaves it so until the socket reconnects.
      return { state: "subscribed", message: null };
    }
    if (group === "dm" && !r.delivered) {
      return r.trust === "auth" && c === "priv"
        ? { state: "quiet", message: null }
        : { state: "unverified", message: null };
    }
    return { state: "caught-up", message: null };
  }

  /** Whether every REQ of a subscription has caught up here and is open, or those for a group it is read for. */
  covers(subId: string, group?: FilterGroup): boolean {
    const sub = this.#subs.get(subId);
    const needed = sub && this.required(sub).filter((n) => !group || n.group === group);
    return (
      needed !== undefined &&
      (!group || needed.length > 0) &&
      needed.every((n) => {
        const r = this.#reqs.get(this.#key(n.group, n.conn, subId));
        return r?.covered === true && r.closed === null;
      })
    );
  }

  /**
   * Whether an outside relay has had its turn after a start: whoever has a place there is caught up
   * or was refused, or it does not answer.
   */
  get settled(): boolean {
    return this.main.ready
      ? this.#flushTimers[this.#main] === undefined &&
          [...this.#reqs.values()].every((r) => r.eose || r.closed !== null)
      : this.main.failing;
  }

  /**
   * Subscribed: connections ready and live, every needed REQ open (no CLOSED). Caught up:
   * additionally every needed REQ reached EOSE with all its events committed.
   */
  health(): {
    subscribed: boolean;
    caughtUp: boolean;
    lastEventAt: number;
    pendingReqs: number;
    probeAge: Record<Role, number>;
  } {
    const needed: (ReqState | undefined)[] = [];
    for (const sub of this.#subs.values()) {
      for (const n of this.required(sub)) {
        needed.push(this.#reqs.get(this.#key(n.group, n.conn, sub.id)));
      }
    }
    const live = (c: Role) => this.#conn(c).ready && !this.stale(c);
    const subscribed =
      live("anon") &&
      (!this.privileged || (live("priv") && this.priv.state !== "auth-failed")) &&
      needed.every((r) => r !== undefined && r.closed === null);
    const now = this.#d.now();
    return {
      subscribed,
      caughtUp: subscribed && needed.every((r) => r?.covered === true && !r.failed),
      lastEventAt: Math.max(this.anon.lastEventAt, this.priv.lastEventAt),
      pendingReqs: [...this.#reqs.values()].filter((r) => !r.eose).length,
      probeAge: {
        anon: this.liveAt.anon > 0 ? now - this.liveAt.anon : -1,
        priv: this.liveAt.priv > 0 ? now - this.liveAt.priv : -1,
      },
    };
  }

  /**
   * REQ planning state: open wire REQs and effective subscription limit per connection,
   * unplaced REQs, queued lookups (gauges, tests).
   */
  planning(): {
    wires: Record<Role, number>;
    maxSubscriptions: Record<Role, number>;
    unplaced: number;
    queuedLookups: number;
    /** People named for `post` whom the relay has no room to be asked for. */
    waitingAuthors: number;
  } {
    return {
      wires: { anon: this.#openWires("anon").length, priv: this.#openWires("priv").length },
      maxSubscriptions: {
        anon: this.#limits("anon").maxSubscriptions,
        priv: this.#limits("priv").maxSubscriptions,
      },
      unplaced: this.#unplaced.anon + this.#unplaced.priv,
      queuedLookups: this.#lookups.queued,
      waitingAuthors: this.#posts.waiting,
    };
  }
}

/** Whether a wire asked for an event like this, whatever its signature is worth. */
const asksFor = (w: Wire, raw: unknown): boolean =>
  isEventShape(raw) &&
  w.filters.some(
    (f) =>
      f.kinds.includes(raw.kind) &&
      raw.created_at >= f.since &&
      raw.tags.some(([name, value]) => name === "p" && f.pubkeys.has(value ?? "")),
  );

const covers = (group: FilterGroup, state: string): boolean =>
  state === "caught-up" || (group === "dm" && state === "quiet");
