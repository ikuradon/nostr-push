/**
 * Evaluates one event for one subscription and commits the result durably
 * (GUIDE §1.3, §1.4, §1.6, §1.8): classification, read authorisation, preferences, mutes,
 * freshness, for a zap its receipt, then seen id + queued push (+ live checkpoint) in one transaction.
 */
import {
  type Category,
  classifyEvent,
  type EventPayload,
  expirationOf,
  type FilterGroup,
  firstTag,
  fromFor,
  groupOfCategory,
  isProtected,
  KIND,
  type NostrEvent,
  PUBLIC_KINDS,
  previewText,
  tagValues,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "./config.ts";
import type { ConnRole, Store, StormClass, SubscriptionRow } from "./db.ts";
import type { Logger } from "./log.ts";
import type { Metrics } from "./metrics.ts";
import { mutesPost, oncePerEvent } from "./mutes.ts";
import { categoriesOf } from "./opt-in.ts";
import type { PrivateMuteCache } from "./private-mutes.ts";
import { ANONYMOUS, type ReadPolicy } from "./read-policy.ts";
import { readZap, type Zap } from "./zap-receipt.ts";

const TWO_DAYS = 2 * 86400;
/** For how long registrations are judged before everything else gets a turn (ms). */
const SLICE = 10;

const previewOf = oncePerEvent(previewText);

export type Phase = "baseline" | "catchup" | "live";

export interface IntakeContext {
  sub: SubscriptionRow;
  relay: string;
  group: FilterGroup;
  /**
   * Which REQ brought it: an anonymous one, one signed in as the gateway (`priv`) or as the user
   * themselves (`user`). Or the relay called with it (NIP-9A).
   */
  conn: "anon" | "priv" | "user" | "callback";
  /**
   * Of what the user alone was given: whether everybody may read it. `ask`: the relay that called; a
   * function asks another way.
   */
  isPublic?: boolean | "ask" | ((id: string) => Promise<boolean>);
  /** The stored body it came in. Taken away with its relay, the event is not told any more. */
  body?: number;
  /**
   * Whether this event may advance the REQ's own checkpoint (sub, relay, group, conn): false
   * after a failed commit on the REQ, which keeps the checkpoint frozen. A function is
   * evaluated inside the commit transaction (the REQ may have been closed or replaced, or the
   * relay may have challenged, while the event waited on the read policy) and names the
   * checkpoint role to advance (`priv` or `priv-u` on the privileged connection).
   */
  primary: boolean | (() => ConnRole | false);
  phase: Phase;
  /** Frozen checkpoint T during catch-up. */
  checkpoint: number | undefined;
  receivedAt: number;
}

/** The checkpoint a live event advances, if any, decided at commit time. */
const advances = (ctx: IntakeContext): ConnRole | false => {
  // Callbacks have no checkpoint (GUIDE §1.4 rule 7).
  if (ctx.phase !== "live" || ctx.conn === "callback") {
    return false;
  }
  const p = typeof ctx.primary === "function" ? ctx.primary() : ctx.primary;
  return p === true ? (ctx.conn === "anon" ? "anon" : "priv") : p;
};

export type Outcome =
  | "duplicate"
  | "baseline"
  | "not-candidate"
  | "denied"
  | "filtered"
  | "muted"
  | "suppressed"
  | "stale"
  /** A zap receipt that does not hold: what it says, or who signed it. */
  | "zap-invalid"
  /** A zap receipt that cannot be checked: no lightning address, or its server gave no document. */
  | "zap-unchecked"
  /** Past its NIP-40 expiration. */
  | "event-expired"
  /** The subscription is no longer active, or the relay that called was taken away. */
  | "expired"
  /** The read policy could not answer: not seen, the REQ's checkpoint must stay frozen. */
  | "deferred"
  | "queued"
  | "coalesced";

/** Push headers per category (GUIDE §1.7). */
export const deliveryClass = (
  category: string,
): { ttl: number; urgency: "high" | "normal" | "low" } => {
  switch (category) {
    case "dm":
    case "reply":
    case "mention":
    case "quote":
      return { ttl: 86400, urgency: "high" };
    case "zap":
      return { ttl: 86400, urgency: "normal" };
    default:
      return { ttl: 3600, urgency: "low" };
  }
};

/** What a category counts as in a burst: a repost or a reaction is a tap (GUIDE §1.8). */
const stormClass = (category: Category): StormClass =>
  category === "repost" || category === "reaction" ? "tapped" : "said";

export interface IntakeDeps {
  store: Store;
  config: GatewayConfig;
  policy: ReadPolicy;
  /** Whether an anonymous read finds the event on the relay (GUIDE §1.6). */
  anonymousLookup: (relay: string, id: string) => Promise<boolean>;
  /** Whether `pubkey` signs the receipts of a user's zaps; `undefined`: that cannot be found out. */
  signsZaps: (sub: SubscriptionRow, pubkey: string) => Promise<boolean | undefined>;
  metrics: Metrics;
  logger: Logger;
  /** Called after a push was queued. */
  onQueued: () => void;
  now: () => number;
  /** Decrypted private mutes; applied only while `config.privateMutes` is on. */
  privateMutes?: PrivateMuteCache;
}

export class Intake {
  readonly #d: IntakeDeps;
  /** The turn given last, and when the event loop last went round because of one. */
  #turns: Promise<void> = Promise.resolve();
  #since = Number.NEGATIVE_INFINITY;

  constructor(deps: IntakeDeps) {
    this.#d = deps;
  }

  async process(ctx: IntakeContext, event: NostrEvent): Promise<Outcome> {
    const outcome = await this.#process(ctx, event);
    this.#d.metrics.inc("nostr_push_events_evaluated_total", { outcome });
    return outcome;
  }

  /**
   * Waits for a turn to judge an event for one registration, in the order they came. A post can
   * name hundreds of them, and what happens between two awaits holds up the sockets, the HTTP
   * API and the sender: they get their turn after each `SLICE`.
   */
  turn(): Promise<void> {
    this.#turns = this.#turns.then(async () => {
      if (performance.now() - this.#since >= SLICE) {
        await new Promise((resolve) => setImmediate(resolve));
        this.#since = performance.now();
      }
    });
    return this.#turns;
  }

  #commitSeen(ctx: IntakeContext, eventId: string): void {
    const { store } = this.#d;
    store.tx(() => {
      store.markSeen(ctx.sub.id, eventId, ctx.receivedAt);
      const role = advances(ctx);
      if (role) {
        store.advanceCheckpoint(ctx.sub.id, ctx.relay, ctx.group, role, ctx.receivedAt);
      }
    });
  }

  async #process(ctx: IntakeContext, event: NostrEvent): Promise<Outcome> {
    const { store, config, policy } = this.#d;
    const { sub } = ctx;
    // Before the look at the seen ids, or another relay's copy could come in between.
    await this.turn();
    if (store.isSeen(sub.id, event.id)) {
      return "duplicate";
    }
    const categories = categoriesOf(sub.preferences, config);
    const category = classifyEvent(event, sub.pubkey, categories);
    if (!category || groupOfCategory(category) !== ctx.group) {
      this.#commitSeen(ctx, event.id);
      return "not-candidate";
    }
    if (ctx.phase === "baseline") {
      // Everything before EOSE of the first REQ is marked seen without notifying.
      this.#commitSeen(ctx, event.id);
      return "baseline";
    }

    // Read authorisation (GUIDE §1.6, §2.1). Unknown means omit / deny.
    const protectedEvent = isProtected(event);
    let recipientMay = false;
    let anonymousReadable = false;
    if (ctx.conn === "anon") {
      recipientMay = true;
      anonymousReadable = !protectedEvent;
    } else if (ctx.conn === "callback" || ctx.conn === "user") {
      // The relay called for this user or gave it to them, so they may read it. Whether everybody
      // may, it has not said: it is asked below, once it is clear that the event will be told.
      recipientMay = true;
    } else {
      if (PUBLIC_KINDS.includes(event.kind) && !protectedEvent) {
        if (await this.#d.anonymousLookup(ctx.relay, event.id)) {
          recipientMay = true;
          anonymousReadable = true;
        }
      }
      if (!recipientMay) {
        const decision = await policy.mayRead(sub.pubkey, event);
        if (decision === "error") {
          // Transient: deny now without marking seen; the watcher keeps the checkpoint frozen
          // and replays from it, so this event is evaluated again.
          return "deferred";
        }
        recipientMay = decision === "allow";
        anonymousReadable =
          recipientMay && !protectedEvent && (await policy.mayRead(ANONYMOUS, event)) === "allow";
      }
      await this.turn();
      if (store.isSeen(sub.id, event.id)) {
        return "duplicate";
      }
    }
    if (!recipientMay) {
      this.#commitSeen(ctx, event.id);
      return "denied";
    }

    if (!categories.includes(category)) {
      this.#commitSeen(ctx, event.id);
      return "filtered";
    }
    const zap = category === "zap" ? readZap(event) : undefined;
    if (category === "zap" && zap?.to !== sub.pubkey) {
      this.#commitSeen(ctx, event.id);
      return "zap-invalid";
    }
    if (zap?.request.pubkey === sub.pubkey) {
      // The user's own, as other events of theirs.
      this.#commitSeen(ctx, event.id);
      return "not-candidate";
    }
    // Who sent it and what they say: a receipt is signed by a server, and the zap is in it.
    const said = zap?.request ?? event;
    const filtered = this.#filter(sub, category, event.id, said);
    if (filtered) {
      this.#commitSeen(ctx, event.id);
      return filtered;
    }

    // Before freshness: an expired event that comes late leaves no `gap`, nothing was missed.
    const expiration = expirationOf(event) ?? Number.POSITIVE_INFINITY;
    if (expiration <= ctx.receivedAt) {
      this.#commitSeen(ctx, event.id);
      return "event-expired";
    }

    // Freshness (GUIDE §1.4 rule 5).
    const M = config.timing.marginSeconds;
    const T =
      ctx.phase === "catchup" && ctx.checkpoint !== undefined ? ctx.checkpoint : ctx.receivedAt;
    const isWrap = event.kind === KIND.sealedGiftWrap;
    // Nobody was promised what is older than the registration, so to drop it is no `gap`.
    const before = !isWrap && event.created_at < sub.created_at;
    const stale = before || event.created_at < T - M - (isWrap ? TWO_DAYS : 0);
    if (stale || event.created_at > ctx.receivedAt + M) {
      store.tx(() => {
        store.markSeen(sub.id, event.id, ctx.receivedAt);
        if (ctx.phase === "catchup" && !before) {
          // Drops after a disconnection are reported as a gap.
          store.setGap(sub.id, Math.min(event.created_at, T - M), ctx.receivedAt);
        }
        const role = advances(ctx);
        if (role) {
          store.advanceCheckpoint(sub.id, ctx.relay, ctx.group, role, ctx.receivedAt);
        }
      });
      return "stale";
    }

    if (zap) {
      // Last of all, or anybody could have the server at the address asked for nothing.
      const signed = await this.#d.signsZaps(sub, event.pubkey);
      await this.turn();
      if (store.isSeen(sub.id, event.id)) {
        return "duplicate";
      }
      if (!signed) {
        this.#commitSeen(ctx, event.id);
        return signed === false ? "zap-invalid" : "zap-unchecked";
      }
    }

    const { isPublic } = ctx;
    if (typeof isPublic !== "boolean" && isPublic && category !== "dm" && !protectedEvent) {
      anonymousReadable = await (isPublic === "ask"
        ? this.#d.anonymousLookup(ctx.relay, event.id)
        : isPublic(event.id));
      await this.turn();
      if (store.isSeen(sub.id, event.id)) {
        return "duplicate";
      }
    } else if (isPublic === true) {
      anonymousReadable = true;
    }

    const payload: EventPayload = {
      v: 1,
      to: sub.pubkey,
      sub: sub.id,
      id: event.id,
      relay: ctx.relay,
      kind: event.kind,
      category,
    };
    if (category !== "dm") {
      payload.created_at = event.created_at;
      if (anonymousReadable && !protectedEvent) {
        // Some clients sign a zap without a name with a key made for it, and say so.
        if (!zap || !firstTag(said, "anon")) {
          payload.from = said.pubkey;
        }
        const preview = previewOf(said);
        if (preview !== undefined) {
          payload.preview = preview;
        }
        if (zap) {
          payload.amount = Math.floor(zap.msats / 1000);
        }
      }
    }
    const outcome = this.#commitPush(ctx, event.id, category, payload, expiration, zap);
    if (outcome === "queued") {
      this.#d.onQueued();
    }
    return outcome;
  }

  /** `event` is what somebody said, which for a zap is not the event of this `id`. */
  #filter(
    sub: SubscriptionRow,
    category: Category,
    id: string,
    event: NostrEvent,
  ): "filtered" | "muted" | "suppressed" | undefined {
    const { store } = this.#d;
    const prefs = sub.preferences;
    if (store.isSuppressed(sub.id, id)) {
      return "suppressed";
    }
    if (category === "dm") {
      // `dm` takes no sender filter. A gift wrap hides its sender; a kind:4 DM shows it, so
      // pubkey mutes (direct and public list) still apply there.
      return event.kind === KIND.dm && this.#muted(sub, category, event) ? "muted" : undefined;
    }
    // `all` or `follows`: anything else (`followers`, and a legacy `none` that predates the
    // database upgrade) lets nothing through.
    const from = fromFor(prefs, category);
    if (from === "follows") {
      const contacts = store.getList(sub.id, KIND.contacts);
      if (!contacts || !tagValues(contacts, "p").includes(event.pubkey)) {
        return "filtered";
      }
    } else if (from !== "all") {
      return "filtered";
    }
    if (this.#muted(sub, category, event)) {
      return "muted";
    }
    return undefined;
  }

  #muted(sub: SubscriptionRow, category: Category, event: NostrEvent): boolean {
    const { store, config, privateMutes } = this.#d;
    const { mutes, public_mute_list } = sub.preferences;
    if (mutes.pubkeys?.includes(event.pubkey)) {
      return true;
    }
    const list = public_mute_list ? store.getList(sub.id, KIND.muteList) : undefined;
    if (list && tagValues(list, "p").includes(event.pubkey)) {
      return true;
    }
    // Not for a `kind:4` DM: nobody can search its closed text.
    if (category !== "dm" && mutesPost(event, mutes, list, config.limits.max_mute_entries)) {
      return true;
    }
    // Private mutes, of people only, add to both, whatever `public_mute_list` says. Read live:
    // the watcher's row snapshot is not refreshed by a PATCH of `private_mutes` alone.
    return (
      config.privateMutes &&
      privateMutes?.has(sub.id, sub.pubkey, store.getPrivateMutes(sub.id), event.pubkey) === true
    );
  }

  /** Seen id, storm accounting, queued push and live checkpoint in one transaction. */
  #commitPush(
    ctx: IntakeContext,
    eventId: string,
    category: Category,
    payload: EventPayload,
    expiration: number,
    zap: Zap | undefined,
  ): "queued" | "coalesced" | "expired" | "duplicate" {
    const { store, config } = this.#d;
    const now = ctx.receivedAt;
    const { burstLimit, burstWindowSeconds } = config.timing;
    const delivery = deliveryClass(category);
    const cls = stormClass(category);
    return store.tx(() => {
      // The lease, status and endpoint revision come from the live row, never from the
      // watcher's snapshot: a renew, re-create or endpoint replacement may have changed them.
      const sub = store.getSubscription(ctx.sub.id);
      const kept = ctx.body === undefined || store.hasCallbackBody(ctx.body);
      if (sub?.status !== "active" || sub.expires_at <= now || !kept) {
        // Not a callback's: its body may be judged again.
        if (sub && ctx.body === undefined) {
          store.markSeen(sub.id, eventId, now);
        }
        return "expired";
      }
      store.markSeen(sub.id, eventId, now);
      const role = advances(ctx);
      if (role) {
        store.advanceCheckpoint(sub.id, ctx.relay, ctx.group, role, now);
      }
      if (zap) {
        // Beside the ids, and as long as these: a server may publish a receipt again, with another id.
        const payment = `zap:${zap.paymentHash}`;
        if (store.isSeen(sub.id, payment)) {
          return "duplicate";
        }
        store.markSeen(sub.id, payment, now);
      }
      const storm = store.getStorm(sub.id, cls);
      const inWindow = storm !== undefined && now < storm.window_start + burstWindowSeconds;
      if (inWindow && storm.sent >= burstLimit) {
        store.putStorm(sub.id, cls, { ...storm, suppressed: storm.suppressed + 1 });
        if (!store.hasCoalesced(sub.id, cls)) {
          store.enqueue({
            sub_id: sub.id,
            endpoint_rev: sub.endpoint_rev,
            payload: null,
            kind: "coalesced",
            category: null,
            storm_class: cls,
            ttl: 86400,
            urgency: "normal",
            deadline: Math.min(storm.window_start + burstWindowSeconds + 86400, sub.expires_at),
            next_at: storm.window_start + burstWindowSeconds,
            created_at: now,
          });
        }
        return "coalesced";
      }
      store.putStorm(
        sub.id,
        cls,
        inWindow
          ? { ...storm, sent: storm.sent + 1 }
          : { window_start: now, sent: 1, suppressed: storm?.suppressed ?? 0 },
      );
      store.enqueue({
        sub_id: sub.id,
        endpoint_rev: sub.endpoint_rev,
        payload: JSON.stringify(payload),
        kind: "event",
        category,
        ttl: delivery.ttl,
        urgency: delivery.urgency,
        // Also the `TTL` header: the push service drops it at the expiration too.
        deadline: Math.min(now + delivery.ttl, sub.expires_at, expiration),
        next_at: now,
        created_at: now,
      });
      return "queued";
    });
  }
}
