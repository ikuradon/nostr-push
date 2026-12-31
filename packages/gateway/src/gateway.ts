/**
 * Composition of the reference gateway: attached relays that it reads, relays that call it
 * (NIP-9A), and outside relays that it reads for whoever wants it (`watches_external`).
 */
import { rmSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import {
  type Diagnostics,
  type DiagnosticsRelay,
  expiringPayload,
  type GatewayMetadata,
  KIND,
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
import { type GatewayConfig, offersDm } from "./config.ts";
import {
  type CallbackFault,
  type ConnRole,
  databaseFiles,
  keepPrivate,
  Store,
  type SubscriptionRow,
} from "./db.ts";
import { httpTransport, type PushTransport, Sender } from "./delivery/sender.ts";
import { buildRouter } from "./http/routes.ts";
import { createServer } from "./http/server.ts";
import { addSetup } from "./http/setup.ts";
import { Inbox } from "./inbox.ts";
import { keysFileOf } from "./instance-keys.ts";
import { Intake } from "./intake.ts";
import { createLogger, type Logger } from "./log.ts";
import { Metrics } from "./metrics.ts";
import { categoriesOf, optInCategories } from "./opt-in.ts";
import { ownerSigner } from "./owner-key.ts";
import { Pairings } from "./pairing.ts";
import { PrivateMuteCache } from "./private-mutes.ts";
import { policyFromConfig, type ReadPolicy } from "./read-policy.ts";
import { Asker } from "./relay/asker.ts";
import { isBlocked } from "./relay/blocked.ts";
import { Doors } from "./relay/doors.ts";
import { neededLists } from "./relay/lists.ts";
import { SignIns } from "./relay/sign-in.ts";
import { enabledGroups, type Group, readsOutside } from "./relay/sources.ts";
import { WatchSet } from "./relay/watch-set.ts";
import type { RelayWatcher } from "./relay/watcher.ts";
import { Setup } from "./setup.ts";
import type { AuthSigner } from "./signer.ts";
import { Verifier } from "./verified.ts";
import {
  httpZapKeyFetcher,
  isForAnother,
  type ZapKeyFetcher,
  ZapKeys,
  zapDocumentOf,
} from "./zap-keys.ts";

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
  zapKeys?: ZapKeyFetcher;
  now?: () => number;
  /** Signs in as the person of a personal gateway (`config.owner`). */
  signer?: AuthSigner;
  /** Its owner had everything deleted: this gateway has stopped, and the program should end. */
  onWiped?: () => void;
}

/** What signs in as the owner of a personal gateway. Two ways would hide which one was used. */
const signerOf = (
  { owner, ownerKeyFile }: GatewayConfig,
  signer: AuthSigner | undefined,
): AuthSigner | undefined => {
  if (owner === undefined || ownerKeyFile === undefined) {
    return signer;
  }
  if (signer) {
    throw new Error("OWNER_KEY_FILE and a signer are both given: take the file away");
  }
  return ownerSigner(ownerKeyFile, owner);
};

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
  /** Who signs the receipts of the users' zaps. */
  readonly zapKeys: ZapKeys;
  /** Every relay that is read. */
  readonly relays: WatchSet;
  /**
   * Whom the gateway may sign in as, and with what: the person of a personal gateway. A signer that is
   * set or taken away here counts at once.
   */
  readonly signIns: SignIns;
  /** Their remote signer (NIP-46): how it comes and goes. */
  readonly pairings: Pairings;
  /** What the owner of a personal gateway sees and does at `/setup`. */
  readonly setup: Setup | undefined;
  /** The attached ones among them. */
  readonly watchers: RelayWatcher[];
  readonly server: http.Server;
  readonly now: () => number;
  readonly startedAt: number;
  #maintenance: NodeJS.Timeout | undefined;
  readonly #onWiped: () => void;
  #wiped: Promise<void> | undefined;

  constructor(config: GatewayConfig, opts: GatewayOptions = {}) {
    // First of all: a key that others can read stops everything.
    const signer = signerOf(config, opts.signer);
    this.config = config;
    this.#onWiped = opts.onWiped ?? (() => {});
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.startedAt = this.now();
    this.logger = opts.logger ?? createLogger({ level: config.logLevel, salt: config.logSalt });
    if (config.owner !== undefined) {
      keepPrivate(config.dbPath);
    }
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
      onGone: (sub) => this.relays.remove(sub.id),
    });
    this.zapKeys = new ZapKeys({
      fetch: opts.zapKeys ?? httpZapKeyFetcher({ allowInsecure: config.allowInsecureEndpoints }),
      now: this.now,
      onAnswer: (result) => this.metrics.inc("nostr_push_zap_documents_total", { result }),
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
      signsZaps: async ({ id, pubkey }, signer, lnurl) => {
        const url = this.#zapDocument(id);
        if (url === undefined) {
          return undefined;
        }
        return isForAnother(this.store.getList(id, KIND.metadata), lnurl)
          ? false
          : this.zapKeys.signs(url, signer, pubkey);
      },
      metrics: this.metrics,
      logger: this.logger,
      onQueued: () => this.sender.kick(),
      now: this.now,
      privateMutes: this.privateMutes,
    });
    const doors = new Doors(config.guest.connectionsPerHost);
    this.asker = new Asker({
      timeoutMs: config.timing.anonymousFetchTimeoutMs,
      lingerMs: config.timing.anonymousLingerMs,
      concurrency: config.reqPlanning.maxConcurrentLookups,
      // Not `allowPrivateRelays`: that is for the operator's own relays, and users name these.
      allowPrivate: config.allowInsecureEndpoints,
      blocked: (relay) => isBlocked(relay, config.blockedRelays),
      userAgent: config.userAgent,
      doors: config.watchExternal ? doors : undefined,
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
    this.signIns = new SignIns({
      serves: (pubkey) => pubkey === config.owner,
      refusals: this.store,
      now: this.now,
      timeoutMs: config.timing.signerTimeoutSeconds * 1000,
      onQuestion: (result) => this.metrics.inc("nostr_push_signer_questions_total", { result }),
    });
    this.relays = new WatchSet({
      config,
      store: this.store,
      intake: this.intake,
      logger: this.logger,
      metrics: this.metrics,
      verifier: this.verifier,
      now: this.now,
      doors,
      signIns: this.signIns,
    });
    this.pairings = new Pairings({
      config,
      store: this.store,
      signIns: this.signIns,
      logger: this.logger,
      now: this.now,
      doors,
      onPaired: () => this.setup?.paired(),
    });
    if (signer) {
      this.signIns.set(signer);
    }
    this.watchers = this.relays.attached;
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
        this.relays.set(sub);
        this.inbox.resume(sub.id);
      },
      onRemoved: (id) => this.#removed(id),
      onRefreshed: (sub) => this.relays.refresh(sub),
      onLists: (id) => this.relays.listChanged(id),
      onAuthors: (id) => this.relays.authorsChanged(id),
      onTest: (sub) => this.signIns.userIsThere(sub.pubkey),
      enqueueControl: (sub, payload) => this.enqueueControl(sub, payload),
      diagnostics: (sub) => this.diagnostics(sub),
      health: () => this.health(),
      metricsText: () => this.metricsText(),
    });
    const { owner } = config;
    if (owner !== undefined) {
      const { store, now, logger, pairings, signIns } = this;
      const diagnostics = (sub: SubscriptionRow) => this.diagnostics(sub);
      this.setup = new Setup({ config, owner, store, pairings, signIns, diagnostics, now });
      const wipe = () => void this.wipe();
      addSetup(router, { config, owner, store, setup: this.setup, logger, now, wipe });
    }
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
      "nostr_push_events_evaluated_total",
      "Events judged for one subscription each, by what came of it",
    );
    this.metrics.describe(
      "nostr_push_zap_documents_total",
      "Questions for the document of a user's lightning address, by whether it came",
    );
    this.metrics.describe(
      "nostr_push_private_mutes_unreadable_total",
      "Stored private mutes found not to decrypt, once per payload (applied as none)",
    );
    this.metrics.describe(
      "nostr_push_outside_events_received_total",
      "Events outside relays sent, copies included",
    );
    this.metrics.describe(
      "nostr_push_outside_events_dropped_total",
      "Dropped at once: too long, late (for a question that was closed meanwhile), not asked for, or with a wrong signature",
    );
    this.metrics.describe(
      "nostr_push_signer_questions_total",
      "Challenges a person's signer was asked to sign, by what came of it",
    );
    this.metrics.describe(
      "nostr_push_lists_read_total",
      "Newer follow and mute lists of registered users read on the relay, one for each subscription",
    );
  }

  /** Where the document of a registration's user lies that says who signs their zaps. */
  #zapDocument(id: string): string | undefined {
    const policy = { allowInsecure: this.config.allowInsecureEndpoints };
    return zapDocumentOf(this.store.getList(id, KIND.metadata), policy);
  }

  /** So that a zap finds its document read, and no server sees from a question when somebody is paid. */
  #readZapKeysAhead(subs: SubscriptionRow[]): void {
    const wanting = subs.filter(
      (sub) =>
        sub.status === "active" && categoriesOf(sub.preferences, this.config).includes("zap"),
    );
    const urls = wanting.map((sub) => this.#zapDocument(sub.id));
    this.zapKeys.readAhead(new Set(urls.filter((url) => url !== undefined)));
  }

  /** A subscription that is no longer stored: off the relays, out of the private-mute cache. */
  #removed(id: string): void {
    this.relays.remove(id);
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

  /**
   * A personal gateway is for one person, and `access` stops only who comes anew. Those who are stored
   * already, from another mode or another `OWNER`, would be served on with nobody knowing, and the way
   * to somebody else's signer would lie there for nothing.
   */
  #onlyTheOwner(): void {
    const { owner } = this.config;
    const others = (pubkeys: string[]) => owner !== undefined && pubkeys.some((p) => p !== owner);
    if (others(this.store.listSubscriptions().map((s) => s.pubkey))) {
      throw new Error(
        "the database has registrations of others than OWNER: give this gateway its own",
      );
    }
    if (others(this.store.pairedPubkeys())) {
      throw new Error(
        "the database has the signer of somebody else than OWNER: give this gateway its own",
      );
    }
  }

  /** Starts relays, sender, maintenance and the HTTP server. Resumes committed pushes. */
  async start(): Promise<void> {
    this.#onlyTheOwner();
    this.pairings.resume();
    this.#sweepAfterKeyChange();
    this.#leaveRefusedHosts();
    if (!optInCategories(this.config).includes("post")) {
      this.store.forgetPosts();
    }
    const active = this.store.listSubscriptions("active");
    // Together, or each registration would wait for the disk.
    this.store.tx(() => {
      for (const sub of active) {
        this.relays.set(sub);
      }
    });
    this.#readZapKeysAhead(active);
    this.#checkOutage();
    this.inbox.sweep();
    this.relays.start();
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
    this.pairings.stop();
    await this.relays.stop();
    await this.sender.stop();
    this.#stillAlive();
    this.policy.close();
    this.store.close();
  }

  /**
   * Leaves nothing of a personal gateway: its pairing, its registrations, the database and the keys it
   * made itself. What the operator has set by hand is not ours to delete.
   */
  wipe(): Promise<void> {
    // Once, however often somebody clicks.
    this.#wiped ??= this.#wipe();
    return this.#wiped;
  }

  async #wipe(): Promise<void> {
    const { dbPath } = this.config;
    // The signer is told while there still is a connection to it.
    this.pairings.unpair();
    try {
      await this.stop();
    } finally {
      const keys = keysFileOf(dbPath);
      for (const file of [keys, `${keys}.new`, ...databaseFiles(dbPath)]) {
        rmSync(file, { force: true });
      }
    }
    this.logger.info("everything deleted by the owner");
    this.#onWiped();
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
    const { max_nip9a_relays, max_read_relays, max_authors, ...limits } = c.limits;
    const optIn = optInCategories(c);
    return {
      version: WIRE_VERSION,
      name: c.name,
      api: `${c.origin}${c.apiPath}`,
      pubkey: c.pubkey,
      vapid_public_key: c.vapid.publicKey,
      retiring_vapid_keys: [],
      watches_external: c.watchExternal,
      accepts_nip9a: c.acceptNip9a,
      attached_relays: c.attachedRelays,
      fallback_relays: c.fallbackRelays,
      ...(c.pushOrigins ? { push_origins: c.pushOrigins } : {}),
      access: c.access,
      payment_url: null,
      limits: {
        ...limits,
        ...(c.acceptNip9a ? { max_nip9a_relays } : {}),
        ...(c.watchExternal ? { max_read_relays } : {}),
        ...(optIn.includes("post") ? { max_authors } : {}),
      },
      preferences: {
        // `dm` only while something can bring one: a category the gateway would never deliver is
        // not offered, so creating or changing a subscription with it gets `400 preference`.
        categories: [
          ...(offersDm(c) ? (["dm"] as const) : []),
          "reply",
          "mention",
          "repost",
          "reaction",
        ],
        ...(optIn.length > 0 ? { opt_in_categories: optIn } : {}),
        from: ["all", "follows"],
        mutes: [...MUTE_TYPES],
        private_mutes: c.privateMutes,
      },
      features: [
        ...(c.acceptBridges ? ["activation", "bridges"] : []),
        // Of no meaning where no proof is asked for.
        ...(c.acceptBridges || c.pushOrigins?.some((o) => o.proof) ? ["blinded_proof"] : []),
        // The mode, not whether a signer is there: that is for its owner's eyes (diagnostics).
        ...(c.owner !== undefined ? ["user_auth"] : []),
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
    for (const id of this.relays.subscriptionIds()) {
      if (!active.has(id)) {
        this.#removed(id);
        this.logger.info("subscription no longer stored", { sub: id });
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
    this.#readZapKeysAhead(subs);
    this.pairings.noticeEnd();
    this.store.pruneSetupAccess(now);
    this.store.pruneSeen(now - timing.seenRetentionSeconds);
    this.store.pruneNip98(now);
    this.inbox.sweep();
    this.#stillAlive();
    this.store.emptyLog();
  }

  diagnostics(sub: SubscriptionRow): Diagnostics {
    const enabled = enabledGroups(sub, this.config);
    const relays = this.relays.states(sub).map(({ url, attached, sources, states }) => {
      const state: DiagnosticsRelay["state"] = {};
      let message: string | null = null;
      for (const g of ["public", "dm", "post"] as const) {
        // Stored from before DM notifications were turned off: kept as the user set it, but
        // nothing watches it, so no relay covers it and readiness is `none`.
        const off = g === "dm" && attached && !this.config.dm;
        const s = off ? { state: "not-covered", message: DM_OFF_MESSAGE } : states[g];
        if (states[g] && s) {
          state[g] = s.state;
          message ??= s.message;
        }
      }
      return { url, sources: [...sources], state, message } satisfies DiagnosticsRelay;
    });
    for (const c of this.config.acceptNip9a ? this.store.listCallbacks(sub.id) : []) {
      const asked = c.verified_at === null ? "callback-pending" : "callback-verified";
      const callback = c.fault === null ? asked : "callback-degraded";
      const message = c.fault === null ? null : FAULT_MESSAGES[c.fault];
      const read = relays.find((r) => r.url === c.relay);
      if (read) {
        read.sources.push("nip9a");
        read.state.callback = callback;
        read.message ??= message;
      } else {
        relays.push({ url: c.relay, sources: ["nip9a"], state: { callback }, message });
      }
    }
    // A relay calls for what names the user, and for nobody else's posts.
    const calledFor = (g: Group) => g !== "post";
    // Which groups a relay's registration names only the client knows (NIP-WP "Acceptance").
    const covers = ({ state }: DiagnosticsRelay, g: Group): boolean =>
      state[g] === "caught-up" ||
      (g === "dm" && state.dm === "quiet") ||
      (calledFor(g) && state.callback === "callback-verified" && (g !== "dm" || this.config.dm));
    const gap = this.store.getGap(sub.id);
    const held = this.store.listRefs(sub.id).map((l) => l.kind);
    const missing = neededLists(sub, this.config).filter((kind) => !held.includes(kind));
    const outside = readsOutside(sub, this.config);
    // The attached relays and those that call need no lists for readiness.
    const needs: Record<Group, number[]> = {
      public: outside ? [KIND.contacts, KIND.relayList, KIND.metadata] : [],
      dm: outside ? [KIND.dmRelayList] : [],
      post: outside ? [KIND.relayList] : [],
    };
    const readiness = (g: Group): Readiness => {
      if (!enabled.includes(g)) {
        return "off";
      }
      const ofGroup = relays.filter(
        ({ state }) => state[g] ?? (calledFor(g) ? state.callback : undefined),
      );
      const covered = sub.status === "active" ? ofGroup.filter((r) => covers(r, g)).length : 0;
      if (covered === 0) {
        return "none";
      }
      const known = !needs[g].some((kind) => missing.includes(kind));
      return covered === ofGroup.length && known && gap === null ? "ok" : "degraded";
    };
    return {
      readiness: {
        public: readiness("public"),
        dm: readiness("dm"),
        ...(enabled.includes("post") ? { post: readiness("post") } : {}),
      },
      missing_lists: missing,
      gap,
      relays,
    };
  }

  /**
   * Healthy when every attached relay is subscribed and caught up: its connections (the
   * privileged one only where it is used, see `RelayWatcher.privileged`) ready and
   * answering liveness probes, every needed REQ open, at EOSE and fully committed. Without an
   * attached relay the gateway is healthy while it can store what others bring. Outside relays are
   * only counted beside it: a restart does not bring one back.
   */
  health(): { ok: boolean; detail: Record<string, unknown> } {
    const relays = this.watchers.map((w) => ({
      url: w.url,
      privileged: w.privileged,
      ...w.health(),
    }));
    const outside = this.config.watchExternal ? { outside: this.relays.counts() } : {};
    let stores = true;
    if (relays.length === 0 || this.config.watchExternal) {
      try {
        this.store.setMeta("last_health", String(this.now()));
      } catch {
        stores = false;
      }
    }
    if (relays.length === 0) {
      return { ok: stores, detail: { relays, stores, ...outside } };
    }
    const ok = stores && relays.every((r) => r.subscribed && r.caughtUp);
    return {
      ok,
      detail: {
        ...outside,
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
    if (this.config.watchExternal) {
      for (const [state, value] of Object.entries(this.relays.counts())) {
        gauges.push({
          name: "nostr_push_outside_relays",
          labels: { state },
          value,
          help: "Outside relays that registrations want, by what they do (left_alone: they refused, are silent or flood; waiting: for a place or a turn). One that is read anonymously and signed in counts twice",
        });
      }
      gauges.push({
        name: "nostr_push_outside_unplaced_reqs",
        value: this.relays.outside.reduce((n, w) => n + w.planning().unplaced, 0),
        help: "Per-subscription REQs waiting for room at full outside relays",
      });
    }
    const active = new Set(this.store.listSubscriptions("active").map((s) => s.id));
    if (optInCategories(this.config).includes("post")) {
      gauges.push({
        name: "nostr_push_post_authors",
        value: this.store.countAuthors(),
        help: "Names on the lists of people whose new posts ring, over all registrations (cap: MAX_AUTHORS_TOTAL)",
      });
      if (this.config.metricsToken !== null) {
        // Not for everybody: a name that others have as well does not add to it.
        gauges.push({
          name: "nostr_push_post_authors_waiting",
          value: [...this.watchers, ...this.relays.outside].reduce(
            (n, w) => n + w.planning().waitingAuthors,
            0,
          ),
          help: "People on them whom relays have no room to be asked for, each once, added up over the relays",
        });
      }
    }
    // One cursor per REQ: where it would resume now. The privileged REQ on a relay that has
    // challenged resumes from its verified checkpoint, or else from its first baseline's
    // boundary (unverified coverage does not count there); on a relay that has not, from
    // the newer of its verified and unverified checkpoints.
    const challenged = new Set(this.watchers.filter((w) => w.priv.challenged).map((w) => w.url));
    const roles = new Map<string, Partial<Record<ConnRole, number>>>();
    for (const c of this.store.allCheckpoints()) {
      // With DM off nothing advances a stored DM checkpoint; it is kept (the catch-up point if
      // DM is turned on again) but is no cursor.
      if (
        !active.has(c.sub_id) ||
        (c.grp === "dm" && !this.config.dm) ||
        // Where a relay has no room for them these wait, and nothing for a user is late.
        c.grp === "post" ||
        // An outside relay may stay away for good, and one that is not read any more stands still.
        !this.config.attachedRelays.includes(c.relay)
      ) {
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
