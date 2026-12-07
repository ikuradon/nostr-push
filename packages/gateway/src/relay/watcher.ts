/**
 * Watches one attached relay for every active subscription (GUIDE §1.1, §1.4, §2.1):
 * a privileged connection authenticated (NIP-42) as the gateway key for restricted kinds
 * and configured mixed-ACL kinds, and an anonymous connection for public kinds. One REQ per
 * (subscription, filter group, connection), each with its own durable checkpoint; baseline,
 * frozen-checkpoint catch-up, live events, liveness probes with deadlines (a probe that gets
 * no EOSE in time forces a reconnect), and per-group diagnostic states computed from every
 * REQs the group needs.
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
 * boundary older than the margin reports the window as a `gap`.
 */
import {
  CATEGORY_KINDS,
  type Category,
  DM_KINDS,
  type FilterGroup,
  finalizeEvent,
  KIND,
  type NostrEvent,
  verifyEvent,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { ConnRole, Store, SubscriptionRow } from "../db.ts";
import type { Intake, Phase } from "../intake.ts";
import type { Logger } from "../log.ts";
import type { Metrics } from "../metrics.ts";
import { type Filter, RelayConnection } from "./connection.ts";

const TWO_DAYS = 2 * 86400;

type Role = "anon" | "priv";

interface ReqState {
  /** Logical REQ: (group, connection, subscription). */
  key: string;
  /** Wire subscription id, fresh for every attempt (a late answer to an earlier attempt is
   * never taken for this one). */
  reqId: string;
  subId: string;
  group: FilterGroup;
  conn: Role;
  kinds: number[];
  /** Connection generation the REQ was sent on. */
  gen: number;
  /**
   * What the privileged socket was when the REQ was sent: authenticated with no challenge
   * pending (`auth`), never challenged (`unverified`), or neither (`none`: replaced after
   * the pending AUTH, never advances). Always `auth` on the anonymous connection.
   */
  trust: "auth" | "unverified" | "none";
  /** The socket's `authEpoch` at send time: a later challenge makes the REQ stale. */
  epoch: number;
  /**
   * Set when the REQ replays from the first baseline boundary (no verified checkpoint yet):
   * the cutoff (the boundary less the margin, never before the subscription) before which
   * replayed events are baseline; gift wraps (undatable) are always baseline there.
   */
  boundary: number | undefined;
  phase: Phase;
  frozen: number | undefined;
  sentAt: number;
  eose: boolean;
  /** EOSE message received (set synchronously; `eose` flips after the commit). */
  eoseReceived: boolean;
  /** dm: an event of the group was delivered on this connection. */
  delivered: boolean;
  /** An event of this REQ failed to commit: never advance its checkpoint. */
  failed: boolean;
  /**
   * EOSE was received while this REQ's results could be trusted for coverage (see
   * `#advanceRole`): only then does the REQ count as caught up and its checkpoint move.
   */
  covered: boolean;
  closed: string | null;
  timer: NodeJS.Timeout | undefined;
  retryTimer: NodeJS.Timeout | undefined;
}

interface Lookup {
  id: string;
  /** Generation of the anonymous socket the lookup was sent on. */
  gen: number;
  resolve: (found: boolean) => void;
  timer: NodeJS.Timeout;
}

interface Probe {
  id: string;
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
  now: () => number;
}

const groupsOf = (sub: SubscriptionRow): Map<FilterGroup, number[]> => {
  const out = new Map<FilterGroup, number[]>();
  const pub = new Set<number>();
  for (const c of sub.preferences.categories as Category[]) {
    if (c === "dm") {
      out.set("dm", [...DM_KINDS]);
    } else if (c !== "zap") {
      for (const k of CATEGORY_KINDS[c] ?? []) {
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

export class RelayWatcher {
  readonly url: string;
  readonly anon: RelayConnection;
  readonly priv: RelayConnection;
  readonly #d: WatcherDeps;
  readonly #subs = new Map<string, SubscriptionRow>();
  /** Current REQ per logical key, and by wire id. */
  readonly #reqs = new Map<string, ReqState>();
  readonly #wire = new Map<string, ReqState>();
  readonly #chains = new Map<string, Promise<unknown>>();
  readonly #lookups = new Map<string, Lookup>();
  /** Consecutive failed attempts per logical REQ (non-auth CLOSED, policy errors): backoff. */
  readonly #closedRetries = new Map<string, number>();
  #probeTimer: NodeJS.Timeout | undefined;
  #probes: Probe[] = [];
  #seq = 0;
  /** Gateway clock of the last sign of life per connection (ready, or a probe's EOSE). */
  readonly liveAt: Record<Role, number> = { anon: 0, priv: 0 };
  #stopped = false;

  constructor(url: string, deps: WatcherDeps) {
    this.url = url;
    this.#d = deps;
    const signAuth = (t: Parameters<typeof finalizeEvent>[0]) =>
      finalizeEvent(t, deps.config.secretKey);
    const allowPrivate = deps.config.allowPrivateRelays;
    const dialUrl = deps.config.relayDialUrls[url];
    const dial = dialUrl === undefined ? {} : { dialUrl };
    this.anon = new RelayConnection(
      { url, logger: deps.logger, label: "anon", allowPrivate, ...dial },
      this.#handlers("anon"),
    );
    this.priv = new RelayConnection(
      { url, logger: deps.logger, label: "priv", signAuth, allowPrivate, ...dial },
      this.#handlers("priv"),
    );
  }

  start(): void {
    this.#stopped = false;
    this.anon.start();
    this.priv.start();
    const interval = this.#d.config.timing.probeIntervalSeconds * 1000;
    this.#probeTimer = setInterval(() => this.#sendProbes(), interval);
    this.#probeTimer.unref();
  }

  /** Stops connections; waits for in-flight event commits. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#probeTimer);
    for (const r of this.#reqs.values()) {
      clearTimeout(r.timer);
      clearTimeout(r.retryTimer);
    }
    this.#resolveLookups();
    this.anon.stop();
    this.priv.stop();
    await Promise.allSettled([...this.#chains.values()]);
  }

  #conn(c: Role): RelayConnection {
    return c === "anon" ? this.anon : this.priv;
  }

  /**
   * The checkpoint this REQ may advance now, if any: it must still be the current REQ, sent
   * on the current socket, open (no CLOSED) and without a failed commit. On the privileged
   * connection, results count only if the socket's AUTH standing is the one the REQ was sent
   * under and still holds: authenticated with no challenge since (`priv`), or never
   * challenged at all (`priv-u`, the NIP's `unverified` mode). While a challenge is pending
   * nothing advances.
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

  #resolveLookups(): void {
    for (const l of this.#lookups.values()) {
      clearTimeout(l.timer);
      l.resolve(false);
    }
    this.#lookups.clear();
  }

  #handlers(c: Role) {
    return {
      onOpen: () => {
        this.#d.logger.info("relay connected", { relay: this.url, conn: c });
      },
      onReady: () => {
        this.liveAt[c] = this.#d.now();
        for (const sub of this.#subs.values()) {
          this.#subscribe(sub, c);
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
          this.#d.logger.info("relay challenged after EOSE", { relay: this.url });
        }
      },
      onAuthenticated: () => {
        // As rx-nostr re-sends its auth-required REQs after a successful AUTH.
        this.liveAt[c] = this.#d.now();
        for (const sub of this.#subs.values()) {
          this.#subscribe(sub, c);
        }
      },
      onAuthFailed: (message: string) => {
        this.#d.logger.warn("relay auth failed", { relay: this.url, reason: message.slice(0, 60) });
      },
      onEvent: (subId: string, event: unknown) => this.#onEvent(c, subId, event),
      onEose: (subId: string) => this.#onEose(c, subId),
      onClosed: (subId: string, message: string) => this.#onClosed(c, subId, message),
      onDisconnect: () => {
        this.#d.logger.warn("relay disconnected", { relay: this.url, conn: c });
        for (const [key, r] of this.#reqs) {
          if (r.conn === c) {
            clearTimeout(r.timer);
            clearTimeout(r.retryTimer);
            this.#reqs.delete(key);
            this.#wire.delete(r.reqId);
            // A new socket starts the backoff afresh.
            this.#closedRetries.delete(key);
          }
        }
        this.#probes = this.#probes.filter((p) => p.conn !== c);
        if (c === "anon") {
          this.#resolveLookups();
        }
      },
    };
  }

  /** Adds or refreshes a subscription (re-REQs with catch-up from stored checkpoints). */
  setSubscription(sub: SubscriptionRow): void {
    this.removeSubscription(sub.id);
    if (sub.status !== "active" || !sub.relays.attached) {
      return;
    }
    this.#subs.set(sub.id, sub);
    if (this.anon.ready) {
      this.#subscribe(sub, "anon");
    }
    if (this.priv.ready) {
      this.#subscribe(sub, "priv");
    }
  }

  /** Replaces the stored row (lease, token, endpoint) without touching the REQs. */
  refreshSubscription(sub: SubscriptionRow): void {
    if (this.#subs.has(sub.id)) {
      this.#subs.set(sub.id, sub);
    }
  }

  removeSubscription(subId: string): void {
    this.#subs.delete(subId);
    for (const [key, r] of this.#reqs) {
      if (r.subId === subId) {
        clearTimeout(r.timer);
        clearTimeout(r.retryTimer);
        this.#conn(r.conn).close(r.reqId);
        this.#reqs.delete(key);
        this.#wire.delete(r.reqId);
        this.#closedRetries.delete(key);
      }
    }
  }

  hasSubscription(subId: string): boolean {
    return this.#subs.has(subId);
  }

  #reqId(group: FilterGroup, conn: Role, subId: string): string {
    return `${group === "dm" ? "d" : "p"}${conn === "anon" ? "a" : "p"}:${subId}`;
  }

  /** The REQs a subscription needs here, and which of them its groups' coverage needs. */
  required(sub: SubscriptionRow): RequiredReq[] {
    const groups = groupsOf(sub);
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

  #subscribe(sub: SubscriptionRow, conn: Role): void {
    const pub = groupsOf(sub).get("public");
    // Public kinds are always also asked anonymously (readability is then known at once).
    if (conn === "anon" && pub) {
      this.#req(sub, "public", "anon", pub);
    }
    for (const r of this.required(sub)) {
      if (r.conn === conn && !(r.conn === "anon" && r.group === "public")) {
        this.#req(sub, r.group, r.conn, r.kinds);
      }
    }
  }

  #req(sub: SubscriptionRow, group: FilterGroup, conn: Role, kinds: number[]): void {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const M = config.timing.marginSeconds;
    const R = config.timing.seenRetentionSeconds;
    const trust = conn === "anon" ? "auth" : this.#privTrust();
    let cp: number | undefined;
    let boundary: number | undefined;
    /** Unverified coverage was claimed since the boundary (an EOSE before the challenge). */
    let claimed = false;
    if (conn === "anon") {
      cp = store.getCheckpoint(sub.id, this.url, group, "anon");
    } else {
      // Durable per role, so the recovery point survives any socket: verified coverage
      // only, except on a relay that has not challenged (then also unverified coverage).
      const verified = store.getCheckpoint(sub.id, this.url, group, "priv");
      const unverified = store.getCheckpoint(sub.id, this.url, group, "priv-u");
      cp =
        trust === "unverified" && unverified !== undefined
          ? Math.max(verified ?? unverified, unverified)
          : verified;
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
      // coverage: catch up from that baseline's boundary, with the margin.
      phase = "catchup";
      since = group === "dm" ? boundary - TWO_DAYS - M : boundary - M;
      cp = boundary;
    } else if (cp === undefined) {
      phase = "baseline";
      since = group === "dm" ? now - TWO_DAYS - M : now;
      if (conn === "priv") {
        store.initCheckpoint(sub.id, this.url, group, "priv-b", now);
      }
      if (needed && sub.created_at < now - M) {
        // An older subscription without a checkpoint on this REQ (its first REQ never
        // reached EOSE, or the REQ is new): events before now are not covered.
        store.setGap(sub.id, Math.max(sub.created_at, now - R), now);
      }
    } else {
      phase = "catchup";
      since = group === "dm" ? cp - TWO_DAYS - M : cp - M;
    }
    if (phase === "catchup") {
      const floor = now - R + M;
      if (since < floor) {
        if (needed) {
          store.setGap(sub.id, since, floor);
        }
        since = floor;
      }
    }
    if (boundary !== undefined && group === "dm" && (claimed || boundary < now - M)) {
      // Gift wraps the relay withheld since the boundary (a challenge that came late, failed
      // or was never answered, or a REQ that never reached EOSE) cannot be told from older
      // ones (their dates are randomised): the window is not covered. Reported when the
      // boundary is older than the margin, whatever the socket's standing and whether or not
      // an EOSE committed before the challenge, and at any age once unverified coverage was
      // claimed since it (the relay answered without the events it withheld).
      store.setGap(sub.id, boundary, now);
    }
    const key = this.#reqId(group, conn, sub.id);
    const c = this.#conn(conn);
    const prev = this.#reqs.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      clearTimeout(prev.retryTimer);
      this.#wire.delete(prev.reqId);
      if (prev.gen === c.generation) {
        c.close(prev.reqId);
      }
    }
    const reqId = `${key}:${++this.#seq}`;
    const state: ReqState = {
      key,
      reqId,
      subId: sub.id,
      group,
      conn,
      kinds,
      gen: c.generation,
      trust,
      epoch: c.authEpoch,
      boundary: boundary === undefined ? undefined : Math.max(boundary - M, sub.created_at),
      phase,
      frozen: cp,
      sentAt: now,
      eose: false,
      eoseReceived: false,
      delivered: false,
      failed: false,
      covered: false,
      closed: null,
      timer: undefined,
      retryTimer: undefined,
    };
    this.#reqs.set(key, state);
    this.#wire.set(reqId, state);
    const filter: Filter = { kinds, "#p": [sub.pubkey], since };
    c.req(reqId, [filter]);
    // A REQ with neither EOSE nor CLOSED in time has failed: retry it.
    state.timer = setTimeout(() => {
      if (this.#reqs.get(key) === state && !state.eose && state.closed === null) {
        this.#d.metrics.inc("nostr_push_req_timeouts_total", { relay: this.url });
        this.#retryReq(state);
      }
    }, config.timing.reqTimeoutSeconds * 1000);
    state.timer.unref();
  }

  /** Retries a REQ with backoff per logical REQ: reqTimeout · 2^n, at most 10 minutes. */
  #scheduleRetry(r: ReqState): void {
    const n = this.#closedRetries.get(r.key) ?? 0;
    this.#closedRetries.set(r.key, n + 1);
    const delay = Math.min(600, this.#d.config.timing.reqTimeoutSeconds * 2 ** n);
    // The no-answer timeout must not re-send ahead of the backoff.
    clearTimeout(r.timer);
    clearTimeout(r.retryTimer);
    r.retryTimer = setTimeout(() => this.#retryReq(r), delay * 1000);
    r.retryTimer.unref();
  }

  /** Re-sends a REQ (catch-up from its own checkpoint) if it is still current. */
  #retryReq(r: ReqState): void {
    if (this.#stopped || this.#reqs.get(r.key) !== r) {
      return;
    }
    const sub = this.#subs.get(r.subId);
    const c = this.#conn(r.conn);
    if (sub && c.ready && c.generation === r.gen) {
      this.#req(sub, r.group, r.conn, r.kinds);
    }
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

  #onEvent(conn: Role, reqId: string, raw: unknown): void {
    if (reqId.startsWith("lk:")) {
      // Anonymous-read lookups count only on the anonymous socket they were sent on.
      const lookup = this.#lookups.get(reqId);
      if (
        conn === "anon" &&
        lookup &&
        lookup.gen === this.anon.generation &&
        (raw as { id?: unknown })?.id === lookup.id &&
        verifyEvent(raw)
      ) {
        clearTimeout(lookup.timer);
        this.#lookups.delete(reqId);
        this.anon.close(reqId);
        lookup.resolve(true);
      }
      return;
    }
    const r = this.#wire.get(reqId);
    if (
      !r ||
      this.#reqs.get(r.key) !== r ||
      r.conn !== conn ||
      r.gen !== this.#conn(conn).generation
    ) {
      return;
    }
    const sub = this.#subs.get(r.subId);
    if (!sub || !verifyEvent(raw)) {
      this.#d.metrics.inc("nostr_push_invalid_events_total", { relay: this.url });
      return;
    }
    const event = raw as NostrEvent;
    if (!event.tags.some((t) => t[0] === "p" && t[1] === sub.pubkey)) {
      return;
    }
    if (r.group === "dm") {
      r.delivered = true;
    }
    const receivedAt = this.#d.now();
    // Phase as of arrival: events before EOSE belong to the replay. Replaying from a first
    // baseline boundary, what predates its cutoff (and every gift wrap, which cannot be
    // dated) is baseline.
    let phase: Phase = r.eoseReceived ? "live" : r.phase;
    if (
      phase === "catchup" &&
      r.boundary !== undefined &&
      (event.kind === KIND.sealedGiftWrap || event.created_at < r.boundary)
    ) {
      phase = "baseline";
    }
    void this.#chain(sub.id, async () => {
      const current = this.#subs.get(sub.id);
      if (!current || this.#stopped) {
        return;
      }
      const ctx = {
        sub: current,
        relay: this.url,
        group: r.group,
        conn,
        // Checked when the queued work runs: the REQ must still be current and open, and
        // after a failed commit the checkpoint stays frozen.
        primary: () => this.#advanceRole(r),
        phase,
        checkpoint: r.frozen,
        receivedAt,
      };
      const fail = () => {
        // Keep the checkpoint frozen and replay from it shortly.
        if (!r.failed) {
          r.failed = true;
          this.#scheduleRetry(r);
        }
      };
      try {
        if ((await this.#d.intake.process(ctx, event)) === "deferred") {
          fail();
        }
      } catch (e) {
        fail();
        throw e;
      }
    });
  }

  #onEose(conn: Role, reqId: string): void {
    if (reqId.startsWith("lk:")) {
      const lookup = this.#lookups.get(reqId);
      if (conn === "anon" && lookup && lookup.gen === this.anon.generation) {
        clearTimeout(lookup.timer);
        this.#lookups.delete(reqId);
        this.anon.close(reqId);
        lookup.resolve(false);
      }
      return;
    }
    const c = this.#conn(conn);
    const probe = this.#probes.find((p) => p.id === reqId && p.conn === conn);
    if (probe) {
      this.#probes = this.#probes.filter((p) => p !== probe);
      c.close(reqId);
      if (probe.gen !== c.generation) {
        return;
      }
      this.liveAt[conn] = Math.max(this.liveAt[conn], this.#d.now());
      // Quiet but healthy: advance the checkpoints of this connection's live, caught-up,
      // unfailed REQs (sent on this socket before the probe) to the probe's send time.
      for (const r of this.#reqs.values()) {
        if (
          r.conn === conn &&
          r.gen === probe.gen &&
          r.covered &&
          !r.failed &&
          r.closed === null &&
          r.sentAt <= probe.sentAt
        ) {
          void this.#chain(r.subId, () => {
            const role = r.covered && this.#advanceRole(r);
            if (role) {
              this.#d.store.advanceCheckpoint(r.subId, this.url, r.group, role, probe.sentAt);
            }
          });
        }
      }
      return;
    }
    const r = this.#wire.get(reqId);
    if (!r || this.#reqs.get(r.key) !== r || r.conn !== conn || r.gen !== c.generation) {
      return;
    }
    clearTimeout(r.timer);
    r.eoseReceived = true;
    void this.#chain(r.subId, () => {
      if (this.#reqs.get(r.key) !== r) {
        return;
      }
      // The checkpoint advances only after all preceding results have committed, and only
      // for an EOSE that proves coverage.
      const role = this.#advanceRole(r);
      if (role) {
        this.#d.store.advanceCheckpoint(r.subId, this.url, r.group, role, r.sentAt);
        r.covered = true;
        this.#closedRetries.delete(r.key);
      }
      r.eose = true;
      r.phase = "live";
    });
  }

  #onClosed(conn: Role, reqId: string, message: string): void {
    if (reqId.startsWith("lk:")) {
      const lookup = this.#lookups.get(reqId);
      if (conn === "anon" && lookup) {
        clearTimeout(lookup.timer);
        this.#lookups.delete(reqId);
        lookup.resolve(false);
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
    const r = this.#wire.get(reqId);
    if (!r || this.#reqs.get(r.key) !== r || r.conn !== conn) {
      return;
    }
    clearTimeout(r.timer);
    r.closed = message || "closed";
    const auth = message.startsWith("auth-required:");
    this.#d.metrics.inc("nostr_push_req_closed_total", {
      relay: this.url,
      reason: auth ? "auth-required" : "other",
    });
    if (!auth) {
      // rate-limited:, error:, … : retry with backoff (auth-required waits for a new AUTH).
      this.#scheduleRetry(r);
    }
  }

  #sendProbes(): void {
    const now = this.#d.now();
    const deadline = this.#d.config.timing.reqTimeoutSeconds;
    for (const c of ["anon", "priv"] as const) {
      const conn = this.#conn(c);
      const pending = this.#probes.filter((p) => p.conn === c);
      const overdue = pending.find((p) => p.gen === conn.generation && now - p.sentAt >= deadline);
      if (overdue) {
        // No EOSE in time: the socket is half-open or the relay stalled. Reconnect; the
        // REQs then catch up from their checkpoints.
        this.#d.metrics.inc("nostr_push_probe_timeouts_total", { relay: this.url, conn: c });
        this.#d.logger.warn("relay probe timed out", { relay: this.url, conn: c });
        this.#probes = this.#probes.filter((p) => p.conn !== c);
        conn.reconnect();
        continue;
      }
      if (!conn.ready || pending.some((p) => p.gen === conn.generation)) {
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
      this.#d.now() - this.liveAt[c] > t.probeIntervalSeconds + t.reqTimeoutSeconds + 1
    );
  }

  /**
   * Anonymous read of one event id on the unauthenticated connection: confirms that the
   * public may read it (GUIDE §1.6). Only an answer on that same socket counts.
   */
  anonymousLookup(id: string): Promise<boolean> {
    if (!this.anon.ready) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const reqId = `lk:${++this.#seq}`;
      const timer = setTimeout(() => {
        this.#lookups.delete(reqId);
        this.anon.close(reqId);
        resolve(false);
      }, this.#d.config.timing.anonymousFetchTimeoutMs);
      timer.unref();
      this.#lookups.set(reqId, { id, gen: this.anon.generation, resolve, timer });
      this.anon.req(reqId, [{ ids: [id], limit: 1 }]);
    });
  }

  /** Diagnostic state per enabled group, from every REQ the group needs on this relay. */
  groupStates(sub: SubscriptionRow): Partial<Record<FilterGroup, GroupState>> {
    const out: Partial<Record<FilterGroup, GroupState>> = {};
    for (const need of this.required(sub)) {
      const s = this.#state(
        this.#reqs.get(this.#reqId(need.group, need.conn, sub.id)),
        need.conn,
        need.group,
      );
      const cur = out[need.group];
      // A group is covered only if every REQ it needs is; otherwise report the first gap.
      if (!cur || covers(need.group, cur.state)) {
        out[need.group] = s;
      }
    }
    return out;
  }

  #state(r: ReqState | undefined, c: Role, group: FilterGroup): GroupState {
    const conn = this.#conn(c);
    if (conn.refused) {
      return { state: "rejected", message: conn.refused };
    }
    if (conn.state === "disconnected" || conn.state === "connecting" || this.stale(c)) {
      return { state: "disconnected", message: null };
    }
    if (c === "priv" && conn.state === "auth-failed" && !r?.delivered) {
      return { state: "auth-required", message: conn.authMessage };
    }
    if (!r) {
      return { state: "connected", message: null };
    }
    if (r.closed !== null) {
      return r.closed.startsWith("auth-required:") && !r.delivered
        ? { state: "auth-required", message: r.closed }
        : { state: "rejected", message: r.closed };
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
      return r.trust === "auth"
        ? { state: "quiet", message: null }
        : { state: "unverified", message: null };
    }
    return { state: "caught-up", message: null };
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
        needed.push(this.#reqs.get(this.#reqId(n.group, n.conn, sub.id)));
      }
    }
    const live = (c: Role) => this.#conn(c).ready && !this.stale(c);
    const subscribed =
      live("anon") &&
      live("priv") &&
      this.priv.state !== "auth-failed" &&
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
}

const covers = (group: FilterGroup, state: string): boolean =>
  state === "caught-up" || (group === "dm" && state === "quiet");
