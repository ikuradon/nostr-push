/**
 * Watches one attached relay for every active subscription (GUIDE §1.1, §1.4, §2.1):
 * a privileged connection authenticated (NIP-42) as the gateway key for restricted kinds
 * and configured mixed-ACL kinds, and an anonymous connection for public kinds. One REQ per
 * (subscription, filter group, connection); baseline, frozen-checkpoint catch-up, live
 * events, liveness probes, and per-group diagnostic states.
 */
import {
  CATEGORY_KINDS,
  type Category,
  DM_KINDS,
  type FilterGroup,
  finalizeEvent,
  type NostrEvent,
  verifyEvent,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "../config.ts";
import type { Store, SubscriptionRow } from "../db.ts";
import type { Intake, Phase } from "../intake.ts";
import type { Logger } from "../log.ts";
import type { Metrics } from "../metrics.ts";
import { type Filter, RelayConnection } from "./connection.ts";

const TWO_DAYS = 2 * 86400;

interface ReqState {
  reqId: string;
  subId: string;
  group: FilterGroup;
  conn: "anon" | "priv";
  primary: boolean;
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
  closed: string | null;
  timer: NodeJS.Timeout | undefined;
}

interface Lookup {
  id: string;
  resolve: (found: boolean) => void;
  timer: NodeJS.Timeout;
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
  readonly #reqs = new Map<string, ReqState>();
  readonly #chains = new Map<string, Promise<unknown>>();
  readonly #lookups = new Map<string, Lookup>();
  #probeTimer: NodeJS.Timeout | undefined;
  #probe: { id: string; conn: "anon" | "priv"; sentAt: number }[] = [];
  #seq = 0;
  lastProbeOk: Record<"anon" | "priv", number> = { anon: 0, priv: 0 };
  #stopped = false;

  constructor(url: string, deps: WatcherDeps) {
    this.url = url;
    this.#d = deps;
    const signAuth = (t: Parameters<typeof finalizeEvent>[0]) =>
      finalizeEvent(t, deps.config.secretKey);
    this.anon = new RelayConnection(
      { url, logger: deps.logger, label: "anon" },
      this.#handlers("anon"),
    );
    this.priv = new RelayConnection(
      { url, logger: deps.logger, label: "priv", signAuth },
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
    }
    for (const l of this.#lookups.values()) {
      clearTimeout(l.timer);
      l.resolve(false);
    }
    this.#lookups.clear();
    this.anon.stop();
    this.priv.stop();
    await Promise.allSettled([...this.#chains.values()]);
  }

  #conn(c: "anon" | "priv"): RelayConnection {
    return c === "anon" ? this.anon : this.priv;
  }

  #handlers(c: "anon" | "priv") {
    return {
      onOpen: () => {
        this.#d.logger.info("relay connected", { relay: this.url, conn: c });
      },
      onReady: () => {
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
        for (const [id, r] of this.#reqs) {
          if (r.conn === c) {
            clearTimeout(r.timer);
            this.#reqs.delete(id);
          }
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

  removeSubscription(subId: string): void {
    this.#subs.delete(subId);
    for (const [id, r] of this.#reqs) {
      if (r.subId === subId) {
        clearTimeout(r.timer);
        this.#conn(r.conn).close(id);
        this.#reqs.delete(id);
      }
    }
  }

  hasSubscription(subId: string): boolean {
    return this.#subs.has(subId);
  }

  #reqId(group: FilterGroup, conn: "anon" | "priv", subId: string): string {
    return `${group === "dm" ? "d" : "p"}${conn === "anon" ? "a" : "p"}:${subId}`;
  }

  #subscribe(sub: SubscriptionRow, conn: "anon" | "priv"): void {
    const groups = groupsOf(sub);
    const pub = groups.get("public");
    if (conn === "anon" && pub) {
      this.#req(sub, "public", "anon", true, pub);
    }
    if (conn === "priv") {
      const mixed = pub?.filter((k) => this.#d.config.privilegedPublicKinds.includes(k)) ?? [];
      if (mixed.length > 0) {
        this.#req(sub, "public", "priv", false, mixed);
      }
      const dm = groups.get("dm");
      if (dm) {
        this.#req(sub, "dm", "priv", true, dm);
      }
    }
  }

  #req(
    sub: SubscriptionRow,
    group: FilterGroup,
    conn: "anon" | "priv",
    primary: boolean,
    kinds: number[],
  ): void {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const M = config.timing.marginSeconds;
    const R = config.timing.seenRetentionSeconds;
    const cp = store.getCheckpoint(sub.id, this.url, group);
    let phase: Phase;
    let since: number;
    if (cp === undefined) {
      phase = "baseline";
      since = group === "dm" ? now - TWO_DAYS - M : now;
    } else {
      phase = "catchup";
      since = group === "dm" ? cp - TWO_DAYS - M : cp - M;
      const floor = now - R + M;
      if (since < floor) {
        if (primary) {
          store.setGap(sub.id, since, floor);
        }
        since = floor;
      }
    }
    const reqId = this.#reqId(group, conn, sub.id);
    const prev = this.#reqs.get(reqId);
    if (prev) {
      clearTimeout(prev.timer);
    }
    const state: ReqState = {
      reqId,
      subId: sub.id,
      group,
      conn,
      primary,
      phase,
      frozen: cp,
      sentAt: now,
      eose: false,
      eoseReceived: false,
      delivered: false,
      failed: false,
      closed: null,
      timer: undefined,
    };
    this.#reqs.set(reqId, state);
    const filter: Filter = { kinds, "#p": [sub.pubkey], since };
    this.#conn(conn).req(reqId, [filter]);
    // A REQ with neither EOSE nor CLOSED in time has failed: retry it.
    state.timer = setTimeout(() => {
      const cur = this.#reqs.get(reqId);
      if (cur === state && !state.eose && state.closed === null && !this.#stopped) {
        this.#d.metrics.inc("nostr_push_req_timeouts_total", { relay: this.url });
        const s = this.#subs.get(sub.id);
        if (s) {
          this.#req(s, group, conn, primary, kinds);
        }
      }
    }, config.timing.reqTimeoutSeconds * 1000);
    state.timer.unref();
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

  #onEvent(conn: "anon" | "priv", reqId: string, raw: unknown): void {
    const lookup = this.#lookups.get(reqId);
    if (lookup) {
      if ((raw as { id?: unknown })?.id === lookup.id && verifyEvent(raw)) {
        clearTimeout(lookup.timer);
        this.#lookups.delete(reqId);
        this.anon.close(reqId);
        lookup.resolve(true);
      }
      return;
    }
    const r = this.#reqs.get(reqId);
    if (!r || r.conn !== conn) {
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
    // Phase as of arrival: events before EOSE belong to the replay.
    const phase: Phase = r.eoseReceived ? "live" : r.phase;
    void this.#chain(sub.id, async () => {
      if (!this.#subs.has(sub.id) || this.#stopped) {
        return;
      }
      const ctx = {
        sub,
        relay: this.url,
        group: r.group,
        conn,
        // After a failed commit the checkpoint stays frozen.
        primary: r.primary && !r.failed,
        phase,
        checkpoint: r.frozen,
        receivedAt,
      };
      try {
        await this.#d.intake.process(ctx, event);
      } catch (e) {
        // Keep the checkpoint frozen so a restart replays this event.
        r.failed = true;
        throw e;
      }
    });
  }

  #onEose(conn: "anon" | "priv", reqId: string): void {
    const lookup = this.#lookups.get(reqId);
    if (lookup) {
      clearTimeout(lookup.timer);
      this.#lookups.delete(reqId);
      this.anon.close(reqId);
      lookup.resolve(false);
      return;
    }
    const probe = this.#probe.find((p) => p.id === reqId && p.conn === conn);
    if (probe) {
      this.#probe = this.#probe.filter((p) => p !== probe);
      this.#conn(conn).close(reqId);
      this.lastProbeOk[conn] = this.#d.now();
      // Quiet but healthy: advance live checkpoints to the probe's send time.
      for (const r of this.#reqs.values()) {
        if (r.conn === conn && r.primary && r.eose && !r.failed) {
          void this.#chain(r.subId, () => {
            if (this.#subs.has(r.subId)) {
              this.#d.store.advanceCheckpoint(r.subId, this.url, r.group, probe.sentAt);
            }
          });
        }
      }
      return;
    }
    const r = this.#reqs.get(reqId);
    if (!r || r.conn !== conn) {
      return;
    }
    clearTimeout(r.timer);
    r.eoseReceived = true;
    void this.#chain(r.subId, () => {
      if (this.#reqs.get(reqId) !== r) {
        return;
      }
      // The checkpoint advances only after all preceding results have committed.
      if (r.primary && !r.failed && this.#subs.has(r.subId)) {
        this.#d.store.advanceCheckpoint(r.subId, this.url, r.group, r.sentAt);
      }
      r.eose = true;
      r.phase = "live";
    });
  }

  #onClosed(conn: "anon" | "priv", reqId: string, message: string): void {
    const lookup = this.#lookups.get(reqId);
    if (lookup) {
      clearTimeout(lookup.timer);
      this.#lookups.delete(reqId);
      lookup.resolve(false);
      return;
    }
    const r = this.#reqs.get(reqId);
    if (!r || r.conn !== conn) {
      return;
    }
    clearTimeout(r.timer);
    r.closed = message || "closed";
    this.#d.metrics.inc("nostr_push_req_closed_total", {
      relay: this.url,
      reason: message.startsWith("auth-required:") ? "auth-required" : "other",
    });
  }

  #sendProbes(): void {
    for (const c of ["anon", "priv"] as const) {
      const conn = this.#conn(c);
      if (!conn.ready) {
        continue;
      }
      const id = `probe:${++this.#seq}`;
      const sentAt = this.#d.now();
      this.#probe.push({ id, conn: c, sentAt });
      conn.req(id, [{ kinds: [0], limit: 0 }]);
    }
    // Forget probes that never answered.
    this.#probe = this.#probe.slice(-4);
  }

  /**
   * Anonymous read of one event id on the unauthenticated connection: confirms that the
   * public may read it (GUIDE §1.6).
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
      this.#lookups.set(reqId, { id, resolve, timer });
      this.anon.req(reqId, [{ ids: [id], limit: 1 }]);
    });
  }

  /** Diagnostic state per enabled group for one subscription. */
  groupStates(sub: SubscriptionRow): Partial<Record<FilterGroup, GroupState>> {
    const groups = groupsOf(sub);
    const out: Partial<Record<FilterGroup, GroupState>> = {};
    if (groups.has("public")) {
      out.public = this.#state(
        this.#reqs.get(this.#reqId("public", "anon", sub.id)),
        "anon",
        "public",
      );
    }
    if (groups.has("dm")) {
      out.dm = this.#state(this.#reqs.get(this.#reqId("dm", "priv", sub.id)), "priv", "dm");
    }
    return out;
  }

  #state(r: ReqState | undefined, c: "anon" | "priv", group: FilterGroup): GroupState {
    const conn = this.#conn(c);
    if (conn.state === "disconnected" || conn.state === "connecting") {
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
    if (!r.eose) {
      return { state: "subscribed", message: null };
    }
    if (group === "dm" && !r.delivered) {
      return conn.state === "authenticated"
        ? { state: "quiet", message: null }
        : { state: "unverified", message: null };
    }
    return { state: "caught-up", message: null };
  }

  /** Subscribed (connections ready, no rejected REQs) and caught up (every REQ at EOSE). */
  health(): { subscribed: boolean; caughtUp: boolean; lastEventAt: number; pendingReqs: number } {
    const reqs = [...this.#reqs.values()];
    const expected = [...this.#subs.values()].reduce((n, s) => {
      const g = groupsOf(s);
      const mixed = (g.get("public") ?? []).some((k) =>
        this.#d.config.privilegedPublicKinds.includes(k),
      );
      return n + (g.has("public") ? 1 : 0) + (g.has("dm") ? 1 : 0) + (mixed ? 1 : 0);
    }, 0);
    const subscribed =
      this.anon.ready &&
      this.priv.ready &&
      this.priv.state !== "auth-failed" &&
      reqs.length >= expected &&
      reqs.every((r) => r.closed === null);
    return {
      subscribed,
      caughtUp: subscribed && reqs.every((r) => r.eose),
      lastEventAt: Math.max(this.anon.lastEventAt, this.priv.lastEventAt),
      pendingReqs: reqs.filter((r) => !r.eose).length,
    };
  }
}
