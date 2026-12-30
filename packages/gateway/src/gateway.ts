/**
 * Composition of the reference gateway (`watches_external: false`): attached relays that it
 * reads, relays that call it (NIP-9A), or both.
 */
import type http from "node:http";
import type { AddressInfo } from "node:net";
import {
  type Diagnostics,
  type DiagnosticsRelay,
  expiringPayload,
  type FilterGroup,
  type GatewayMetadata,
  MUTE_TYPES,
  matchPushOrigin,
  type Readiness,
  WIRE_VERSION,
} from "@nostr-push/protocol";
import {
  atHost,
  BridgeVerifier,
  httpKeyFetcher,
  type KeyFetcher,
  OpenActivations,
} from "./bridge.ts";
import { Callbacks } from "./callbacks.ts";
import type { GatewayConfig } from "./config.ts";
import { type CallbackFault, type ConnRole, Store, type SubscriptionRow } from "./db.ts";
import { httpTransport, type PushTransport, Sender } from "./delivery/sender.ts";
import { buildRouter } from "./http/routes.ts";
import { createServer } from "./http/server.ts";
import { Inbox } from "./inbox.ts";
import { Intake } from "./intake.ts";
import { createLogger, type Logger } from "./log.ts";
import { Metrics } from "./metrics.ts";
import { PrivateMuteCache } from "./private-mutes.ts";
import { policyFromConfig, type ReadPolicy } from "./read-policy.ts";
import { Asker } from "./relay/asker.ts";
import { neededLists } from "./relay/lists.ts";
import { RelayWatcher } from "./relay/watcher.ts";
import { Verifier } from "./verified.ts";

/** `meta` key: the gateway pubkey at the last start, which private mutes are encrypted to. */
export const PRIVATE_MUTES_KEY = "private_mutes_pubkey";

/** Diagnostics message for a stored `dm` preference while DM notifications are off. */
export const DM_OFF_MESSAGE = "dm notifications are not offered by this gateway";

/** Diagnostics messages for `callback-degraded`: what was wrong with the relay's last call. */
export const FAULT_MESSAGES: Record<CallbackFault, string> = {
  other_relay: "the relay calls itself by another name than the one registered",
  no_event: "the relay calls without the event, and the gateway could not read it there",
  invalid: "the relay sent an event whose id or signature is wrong",
  not_addressed: "the relay sent an event that is not for this user",
};

export interface GatewayOptions {
  logger?: Logger;
  /** Replaces the policy of `config.mayRead`. It does not turn DM on: set `config.dm` too. */
  policy?: ReadPolicy;
  transport?: PushTransport;
  bridgeKeys?: KeyFetcher;
  now?: () => number;
}

export class Gateway {
  readonly config: GatewayConfig;
  readonly store: Store;
  readonly logger: Logger;
  readonly metrics = new Metrics();
  readonly policy: ReadPolicy;
  readonly sender: Sender;
  readonly intake: Intake;
  readonly verifier = new Verifier();
  /** Decrypted private mutes, in memory only (never logged). */
  readonly privateMutes: PrivateMuteCache;
  /** The addresses relays call (NIP-9A). */
  readonly callbacks: Callbacks;
  /** What relays posted there. */
  readonly inbox: Inbox;
  /** Asks those relays for single events. */
  readonly asker: Asker;
  readonly watchers: RelayWatcher[];
  readonly server: http.Server;
  readonly now: () => number;
  readonly startedAt: number;
  #maintenance: NodeJS.Timeout | undefined;

  constructor(config: GatewayConfig, opts: GatewayOptions = {}) {
    this.config = config;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.startedAt = this.now();
    this.logger = opts.logger ?? createLogger({ level: config.logLevel, salt: config.logSalt });
    this.store = new Store(config.dbPath);
    this.policy = opts.policy ?? policyFromConfig(config.mayRead);
    this.privateMutes = new PrivateMuteCache(config.secretKey, {
      onError: () => this.metrics.inc("nostr_push_private_mutes_unreadable_total"),
    });
    this.callbacks = new Callbacks(
      this.store,
      config.secretKey,
      `${config.origin}${config.apiPath}/9a/`,
    );
    this.sender = new Sender({
      store: this.store,
      config,
      logger: this.logger,
      metrics: this.metrics,
      transport: opts.transport ?? httpTransport(config.allowInsecureEndpoints),
      now: this.now,
      onGone: (sub) => this.#forEachWatcher((w) => w.removeSubscription(sub.id)),
    });
    const attached = (relay: string) => this.watchers.find((w) => w.url === relay);
    this.intake = new Intake({
      store: this.store,
      config,
      policy: this.policy,
      anonymousLookup: async (relay, id) => {
        const watcher = attached(relay);
        return watcher
          ? ((await watcher.anonymousLookup(id)) ?? null) !== null
          : this.asker.isPublic(relay, id);
      },
      metrics: this.metrics,
      logger: this.logger,
      onQueued: () => this.sender.kick(),
      now: this.now,
      privateMutes: this.privateMutes,
    });
    this.asker = new Asker({
      timeoutMs: config.timing.anonymousFetchTimeoutMs,
      lingerMs: config.timing.anonymousLingerMs,
      concurrency: config.reqPlanning.maxConcurrentLookups,
      // Not `allowPrivateRelays`: that is for the operator's own relays, and users name these.
      allowPrivate: config.allowInsecureEndpoints,
    });
    this.inbox = new Inbox({
      store: this.store,
      intake: this.intake,
      isAttached: (relay) => attached(relay) !== undefined,
      ask: (relay, id) => attached(relay)?.anonymousLookup(id) ?? this.asker.event(relay, id),
      verifier: this.verifier,
      metrics: this.metrics,
      logger: this.logger,
      now: this.now,
    });
    this.watchers = config.attachedRelays.map(
      (url) =>
        new RelayWatcher(url, {
          config,
          store: this.store,
          intake: this.intake,
          logger: this.logger,
          metrics: this.metrics,
          verifier: this.verifier,
          now: this.now,
        }),
    );
    const bridge = new BridgeVerifier(
      opts.bridgeKeys ?? httpKeyFetcher({ allowInsecure: config.allowInsecureEndpoints }),
      this.now,
    );
    const router = buildRouter({
      config,
      store: this.store,
      logger: this.logger,
      bridge,
      activations: new OpenActivations(config.maxPendingPerBridge),
      callbacks: this.callbacks,
      inbox: this.inbox,
      now: this.now,
      metadata: () => this.metadata(),
      privateMutes: this.privateMutes,
      onChanged: (sub) => {
        this.#forEachWatcher((w) => w.setSubscription(sub));
        this.inbox.resume(sub.id);
      },
      onRemoved: (id) => this.#removed(id),
      onRefreshed: (sub) => this.#forEachWatcher((w) => w.refreshSubscription(sub)),
      enqueueControl: (sub, payload) => this.enqueueControl(sub, payload),
      diagnostics: (sub) => this.diagnostics(sub),
      health: () => this.health(),
      metricsText: () => this.metricsText(),
    });
    this.server = createServer({
      router,
      origin: config.origin,
      maxBodyBytes: config.limits.max_body_bytes,
      logger: this.logger,
      trustProxy: config.trustProxy,
      rateLimitPerMinute: config.rateLimitPerMinute,
      onResponse: (route, method, status) =>
        this.metrics.inc("nostr_push_http_requests_total", {
          route,
          method,
          status: String(status),
        }),
    });
    this.metrics.describe(
      "nostr_push_http_requests_total",
      "HTTP requests by registered route, method and status (429: rate limited or a limit)",
    );
    this.metrics.describe(
      "nostr_push_private_mutes_unreadable_total",
      "Stored private mutes found not to decrypt, once per payload (applied as none)",
    );
    this.metrics.describe(
      "nostr_push_lists_read_total",
      "Newer follow and mute lists of registered users read on the relay, one for each subscription",
    );
  }

  /** A subscription that is no longer stored: off the relays, out of the private-mute cache. */
  #removed(id: string): void {
    this.#forEachWatcher((w) => w.removeSubscription(id));
    this.privateMutes.forget(id);
  }

  /**
   * After a change of the gateway's key. Stored private mutes are encrypted to its pubkey: none of
   * them decrypts any more, so all are cleared (clients see `has_private_mutes: false` and the
   * pubkey change, and send them again). Callbacks get the addresses the new key makes. Runs
   * before anything reads either.
   */
  #sweepAfterKeyChange(): void {
    const { cleared, renewed } = this.store.tx(() => {
      const was = this.store.getMeta(PRIVATE_MUTES_KEY);
      const changed = was !== undefined && was !== this.config.pubkey;
      this.store.setMeta(PRIVATE_MUTES_KEY, this.config.pubkey);
      return {
        cleared: changed ? this.store.clearPrivateMutes() : 0,
        renewed: changed ? this.callbacks.renew() : 0,
      };
    });
    if (cleared > 0) {
      this.logger.info("private mutes cleared after a gateway key change", { count: cleared });
    }
    if (renewed > 0) {
      this.logger.info("callbacks renewed after a gateway key change", { count: renewed });
    }
  }

  #forEachWatcher(fn: (w: RelayWatcher) => void): void {
    for (const w of this.watchers) {
      fn(w);
    }
  }

  /**
   * A host the operator refuses gets nothing any more, also for the subscriptions that are there:
   * their clients see `gone`, and are refused when they come back.
   */
  #leaveRefusedHosts(): void {
    const { refusedHosts, pushOrigins = [] } = this.config;
    if (refusedHosts.length === 0) {
      return;
    }
    for (const sub of this.store.listSubscriptions()) {
      if (
        sub.status !== "gone" &&
        atHost(sub.endpoint, refusedHosts) &&
        !matchPushOrigin(sub.endpoint, pushOrigins)
      ) {
        this.sender.markGone(sub);
      }
    }
  }

  /** Starts relays, sender, maintenance and the HTTP server. Resumes committed pushes. */
  async start(): Promise<void> {
    this.#sweepAfterKeyChange();
    this.#leaveRefusedHosts();
    for (const sub of this.store.listSubscriptions("active")) {
      this.#forEachWatcher((w) => w.setSubscription(sub));
    }
    this.#checkOutage();
    this.inbox.sweep();
    this.#forEachWatcher((w) => w.start());
    this.sender.start();
    this.#maintenance = setInterval(
      () => this.maintenance(),
      this.config.timing.maintenanceIntervalSeconds * 1000,
    );
    this.#maintenance.unref();
    await new Promise<void>((resolve) =>
      this.server.listen(this.config.port, this.config.listenHost, resolve),
    );
    this.logger.info("gateway listening", { port: this.port });
  }

  get port(): number {
    return (this.server.address() as AddressInfo | null)?.port ?? 0;
  }

  async stop(): Promise<void> {
    clearInterval(this.#maintenance);
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    // First, so that what it has asked the relays is still answered.
    await this.inbox.stop();
    this.asker.stop();
    await Promise.all(this.watchers.map((w) => w.stop()));
    await this.sender.stop();
    this.#stillAlive();
    this.policy.close();
    this.store.close();
  }

  /**
   * After more than an hour without taking calls, relays' retries come too late to be told: each
   * subscription they call for gets a `gap` (GUIDE §1.4 rule 7). The time the operator had
   * callbacks turned off counts too.
   */
  #checkOutage(): void {
    const now = this.now();
    const last = Number(this.store.getMeta("last_alive") ?? now);
    if (this.config.acceptNip9a && now - last > this.config.timing.marginSeconds) {
      this.store.setCallbackGaps(last, now);
    }
    this.#stillAlive();
  }

  #stillAlive(): void {
    if (this.config.acceptNip9a) {
      this.store.setMeta("last_alive", String(this.now()));
    }
  }

  metadata(): GatewayMetadata {
    const c = this.config;
    const { max_nip9a_relays, ...limits } = c.limits;
    return {
      version: WIRE_VERSION,
      name: c.name,
      api: `${c.origin}${c.apiPath}`,
      pubkey: c.pubkey,
      vapid_public_key: c.vapid.publicKey,
      retiring_vapid_keys: [],
      watches_external: false,
      accepts_nip9a: c.acceptNip9a,
      attached_relays: c.attachedRelays,
      fallback_relays: [],
      ...(c.pushOrigins ? { push_origins: c.pushOrigins } : {}),
      access: c.access,
      payment_url: null,
      limits: c.acceptNip9a ? { ...limits, max_nip9a_relays } : limits,
      preferences: {
        // `dm` only while DM notifications are on (`config.dm`): a category the gateway would
        // never deliver is not offered, so creating or changing a subscription with it gets
        // `400 preference`.
        categories: [...(c.dm ? (["dm"] as const) : []), "reply", "mention", "repost", "reaction"],
        from: ["all", "follows"],
        mutes: [...MUTE_TYPES],
        private_mutes: c.privateMutes,
      },
      features: [
        ...(c.acceptBridges ? ["activation", "bridges"] : []),
        // Of no meaning where no proof is asked for.
        ...(c.acceptBridges || c.pushOrigins?.some((o) => o.proof) ? ["blinded_proof"] : []),
      ],
      ...(c.contact ? { contact: c.contact } : {}),
    };
  }

  enqueueControl(sub: SubscriptionRow, payload: object): void {
    const now = this.now();
    this.store.enqueue({
      sub_id: sub.id,
      endpoint_rev: sub.endpoint_rev,
      payload: JSON.stringify(payload),
      kind: "control",
      category: null,
      ttl: 86400,
      urgency: "normal",
      deadline: Math.min(now + 86400, sub.expires_at),
      next_at: now,
      created_at: now,
    });
    this.sender.kick();
  }

  /**
   * Leases (expiring push, deletion at expiry), retention pruning, and subscriptions deleted
   * by another process (the admin CLI) taken off the relays.
   */
  maintenance(): void {
    const now = this.now();
    const { timing } = this.config;
    const subs = this.store.listSubscriptions();
    const active = new Set(subs.filter((s) => s.status === "active").map((s) => s.id));
    // Decrypted lists of deleted or cleared subscriptions (admin delete or purge) go too.
    this.privateMutes.retain(
      new Set(subs.filter((s) => s.private_mutes !== null).map((s) => s.id)),
    );
    for (const w of this.watchers) {
      for (const id of w.subscriptionIds()) {
        if (!active.has(id)) {
          w.removeSubscription(id);
          this.privateMutes.forget(id);
          this.logger.info("subscription no longer stored", { sub: id });
        }
      }
    }
    for (const sub of subs) {
      if (sub.expires_at <= now) {
        this.store.deleteSubscription(sub.id);
        this.#removed(sub.id);
        this.logger.info("subscription expired", { sub: sub.id });
        continue;
      }
      if (
        sub.status === "active" &&
        sub.expiring_sent === 0 &&
        sub.expires_at - now <= timing.expiringLeadSeconds
      ) {
        this.store.updateSubscription(sub.id, { expiring_sent: 1 });
        this.enqueueControl(sub, expiringPayload(sub.pubkey, sub.id, sub.expires_at));
      }
    }
    this.store.pruneSeen(now - timing.seenRetentionSeconds);
    this.store.pruneNip98(now);
    this.inbox.sweep();
    this.#stillAlive();
    this.store.emptyLog();
  }

  diagnostics(sub: SubscriptionRow): Diagnostics {
    const cats = sub.preferences.categories;
    const enabled: Record<FilterGroup, boolean> = {
      public: cats.some((c) => c !== "dm" && c !== "zap"),
      dm: cats.includes("dm"),
    };
    const relays: DiagnosticsRelay[] = [];
    if (sub.relays.attached) {
      for (const w of this.watchers) {
        const states = sub.status === "active" ? w.groupStates(sub) : {};
        const state: DiagnosticsRelay["state"] = {};
        let message: string | null = null;
        for (const g of ["public", "dm"] as const) {
          if (!enabled[g]) {
            continue;
          }
          if (g === "dm" && !this.config.dm) {
            // Stored from before DM notifications were turned off: kept as the user set it,
            // but nothing watches it, so no relay covers it and readiness is `none`.
            state.dm = "not-covered";
            message ??= DM_OFF_MESSAGE;
            continue;
          }
          const s = states[g] ?? { state: "disconnected", message: null };
          state[g] = s.state;
          message ??= s.message;
        }
        relays.push({ url: w.url, sources: ["attached"], state, message });
      }
    }
    for (const c of this.config.acceptNip9a ? this.store.listCallbacks(sub.id) : []) {
      const asked = c.verified_at === null ? "callback-pending" : "callback-verified";
      const callback = c.fault === null ? asked : "callback-degraded";
      const message = c.fault === null ? null : FAULT_MESSAGES[c.fault];
      const attached = relays.find((r) => r.url === c.relay);
      if (attached) {
        attached.sources.push("nip9a");
        attached.state.callback = callback;
        attached.message ??= message;
      } else {
        relays.push({ url: c.relay, sources: ["nip9a"], state: { callback }, message });
      }
    }
    // Which groups a relay's registration names only the client knows (NIP-WP "Acceptance").
    const covers = ({ state }: DiagnosticsRelay, g: FilterGroup): boolean =>
      state[g] === "caught-up" ||
      (g === "dm" && state.dm === "quiet") ||
      (state.callback === "callback-verified" && (g !== "dm" || this.config.dm));
    const gap = this.store.getGap(sub.id);
    const readiness = (g: FilterGroup): Readiness => {
      if (!enabled[g]) {
        return "off";
      }
      const covered = sub.status === "active" ? relays.filter((r) => covers(r, g)).length : 0;
      if (covered === 0) {
        return "none";
      }
      // These sources need no lists for readiness.
      return covered === relays.length && gap === null ? "ok" : "degraded";
    };
    const held = this.store.listRefs(sub.id).map((l) => l.kind);
    return {
      readiness: { public: readiness("public"), dm: readiness("dm") },
      missing_lists: neededLists(sub).filter((kind) => !held.includes(kind)),
      gap,
      relays,
    };
  }

  /**
   * Healthy when every attached relay is subscribed and caught up: its connections (the
   * privileged one only where it is used, see `RelayWatcher.privileged`) ready and
   * answering liveness probes, every needed REQ open, at EOSE and fully committed. A gateway
   * that is only called by relays is healthy while it can store what they bring.
   */
  health(): { ok: boolean; detail: Record<string, unknown> } {
    const relays = this.watchers.map((w) => ({
      url: w.url,
      privileged: w.privileged,
      ...w.health(),
    }));
    if (relays.length === 0) {
      let ok = true;
      try {
        this.#stillAlive();
      } catch {
        ok = false;
      }
      return { ok, detail: { relays, stores: ok } };
    }
    const ok = relays.every((r) => r.subscribed && r.caughtUp);
    return {
      ok,
      detail: {
        relays: relays.map(({ url, privileged, subscribed, caughtUp, probeAge }) => ({
          url,
          // Without the privileged connection (no DM, no mixed-ACL kinds) it is not opened
          // and not part of the condition.
          privileged,
          subscribed,
          caughtUp,
          probeAgeSeconds: privileged ? probeAge : { anon: probeAge.anon },
        })),
      },
    };
  }

  metricsText(): string {
    const now = this.now();
    const gauges: {
      name: string;
      labels?: Record<string, string>;
      value: number;
      help?: string;
    }[] = [];
    for (const w of this.watchers) {
      const h = w.health();
      gauges.push({
        name: "nostr_push_relay_last_event_age_seconds",
        labels: { relay: w.url },
        value: h.lastEventAt > 0 ? now - h.lastEventAt : -1,
        help: "Seconds since the last event from the relay (-1: none yet)",
      });
      gauges.push({
        name: "nostr_push_relay_subscribed",
        labels: { relay: w.url },
        value: h.subscribed ? 1 : 0,
      });
      gauges.push({
        name: "nostr_push_relay_caught_up",
        labels: { relay: w.url },
        value: h.caughtUp ? 1 : 0,
      });
      for (const c of w.privileged ? (["anon", "priv"] as const) : (["anon"] as const)) {
        gauges.push({
          name: "nostr_push_relay_probe_age_seconds",
          labels: { relay: w.url, conn: c },
          value: h.probeAge[c],
          help: "Seconds since the connection last answered a liveness probe (-1: never)",
        });
      }
      gauges.push({
        name: "nostr_push_relay_pending_reqs",
        labels: { relay: w.url },
        value: h.pendingReqs,
      });
      const p = w.planning();
      for (const c of ["anon", "priv"] as const) {
        gauges.push({
          name: "nostr_push_relay_wire_reqs",
          labels: { relay: w.url, conn: c },
          value: p.wires[c],
          help: "Open wire REQs (merged per-subscription REQs) per connection",
        });
      }
      gauges.push({
        name: "nostr_push_relay_unplaced_reqs",
        labels: { relay: w.url },
        value: p.unplaced,
        help: "Per-subscription REQs waiting for room under the relay's subscription limit",
      });
      gauges.push({
        name: "nostr_push_relay_queued_lookups",
        labels: { relay: w.url },
        value: p.queuedLookups,
        help: "Anonymous-read lookups waiting for a free subscription slot",
      });
    }
    const active = new Set(this.store.listSubscriptions("active").map((s) => s.id));
    // One cursor per REQ: where it would resume now. The privileged REQ on a relay that has
    // challenged resumes from its verified checkpoint, or else from its first baseline's
    // boundary (unverified coverage does not count there); on a relay that has not, from
    // the newer of its verified and unverified checkpoints.
    const challenged = new Set(this.watchers.filter((w) => w.priv.challenged).map((w) => w.url));
    const roles = new Map<string, Partial<Record<ConnRole, number>>>();
    for (const c of this.store.allCheckpoints()) {
      // With DM off nothing advances a stored DM checkpoint; it is kept (the catch-up point if
      // DM is turned on again) but is no cursor.
      if (!active.has(c.sub_id) || (c.grp === "dm" && !this.config.dm)) {
        continue;
      }
      const key = `${c.sub_id} ${c.relay} ${c.grp} ${c.conn === "anon" ? "anon" : "priv"}`;
      const r = roles.get(key) ?? {};
      r[c.conn as ConnRole] = c.checkpoint;
      roles.set(key, r);
    }
    const cps: number[] = [];
    for (const [key, r] of roles) {
      const relay = key.split(" ")[1] as string;
      const cp =
        r.anon ??
        (challenged.has(relay)
          ? (r.priv ?? r["priv-b"])
          : r.priv !== undefined || r["priv-u"] !== undefined
            ? Math.max(r.priv ?? 0, r["priv-u"] ?? 0)
            : undefined);
      if (cp !== undefined) {
        cps.push(cp);
      }
    }
    gauges.push({
      name: "nostr_push_cursor_lag_seconds",
      value: cps.length > 0 ? now - Math.min(...cps) : 0,
      help: "Age of the oldest checkpoint of an active subscription",
    });
    gauges.push({ name: "nostr_push_queue_depth", value: this.store.queueDepth() });
    const waiting = this.store.waitingCallbackBodies();
    if (this.config.acceptNip9a || waiting.length > 0) {
      gauges.push({
        name: "nostr_push_callback_bodies_waiting",
        value: waiting.reduce((n, w) => n + w.count, 0),
        help: "Stored bodies of NIP-9A callbacks that are not worked off yet",
      });
    }
    for (const [status, n] of Object.entries(this.store.countByStatus())) {
      gauges.push({ name: "nostr_push_subscriptions", labels: { status }, value: n });
    }
    return this.metrics.render(gauges);
  }
}
