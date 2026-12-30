/**
 * What relays post to callbacks (NIP-9A, GUIDE §1.5). A body is stored before the relay gets its
 * `200` and worked off afterwards, once: a restart in between loses nothing, and the ids already
 * seen keep a second copy from ringing twice.
 */
import {
  DM_KINDS,
  isLowerHex,
  type NostrEvent,
  sameRelay,
  tagValues,
  tryNormalizeRelayUrl,
  verifyEvent,
} from "@nostr-push/protocol";
import type { CallbackBodyRow, CallbackFault, CallbackRow, Store, SubscriptionRow } from "./db.ts";
import { ApiError, badRequest } from "./http/errors.ts";
import type { Intake, IntakeContext } from "./intake.ts";
import type { Logger } from "./log.ts";
import type { Metrics } from "./metrics.ts";
import type { Answer } from "./relay/lookups.ts";

/** A body holds one event; what relays accept is far below this. */
export const MAX_CALLBACK_BODY = 256 * 1024;
/** Bodies one callback may post in a minute, and at once. */
export const CALLBACK_RATE = { perMinute: 60, burst: 120 };
/** With a look every minute none lies here for an hour: private events are among them. */
const KEEP_SECONDS = 50 * 60;
/** For all callbacks together. Above it relays wait, so that they cannot fill the disk. */
const MAX_WAITING_BYTES = 64 * 1024 * 1024;

export interface InboxDeps {
  store: Store;
  intake: Intake;
  /** Asks a relay for one event by its id, as anybody could. */
  ask: (relay: string, id: string) => Promise<Answer>;
  /** May be asked without the user's consent (NIP-WP `refetch`). */
  isAttached: (relay: string) => boolean;
  metrics: Metrics;
  logger: Logger;
  now: () => number;
}

/** Why a body is dropped for good. */
type Dropped = CallbackFault | "inactive" | "too_old";

interface Delivery {
  id: string;
  relay: string;
  event?: unknown;
}

const parseDelivery = (text: string | undefined): Delivery => {
  let v: Partial<Delivery> | null = null;
  try {
    v = JSON.parse(text ?? "");
  } catch {
    // The parser's message quotes the body: it goes no further.
  }
  if (!isLowerHex(v?.id, 32) || typeof v?.relay !== "string") {
    throw badRequest("no NIP-9A body");
  }
  return v as Delivery;
};

export class Inbox {
  readonly #d: InboxDeps;
  /** Callbacks whose bodies are being worked off, by subscription and relay. */
  readonly #lanes = new Map<string, Promise<void>>();
  #waitingBytes = 0;
  #stopped = false;

  constructor(deps: InboxDeps) {
    this.#d = deps;
    deps.metrics.describe(
      "nostr_push_callback_bodies_received_total",
      "Bodies that relays posted to NIP-9A callbacks, stored or not",
    );
    deps.metrics.describe(
      "nostr_push_callback_bodies_stored_total",
      "Bodies that relays posted to NIP-9A callbacks and the gateway stored",
    );
    deps.metrics.describe(
      "nostr_push_callback_bodies_dropped_total",
      "Bodies of NIP-9A callbacks that were dropped before their event was judged, by reason",
    );
  }

  /** Takes in a body for `callback`. When it returns, the relay need not send it again. */
  take(callback: CallbackRow, text: string | undefined): void {
    const { store, metrics, logger, now } = this.#d;
    metrics.inc("nostr_push_callback_bodies_received_total");
    const { relay } = parseDelivery(text);
    if (tryNormalizeRelayUrl(relay) !== callback.relay) {
      this.#faulty(callback, "other_relay");
      return;
    }
    if (callback.status !== "active") {
      store.missedWhileGone(callback.sub_id, now());
      this.#drop("inactive");
      return;
    }
    const body = text as string;
    const bytes = Buffer.byteLength(body);
    const later = () => new ApiError(503, "unavailable", "cannot store it now", {}, 60);
    if (this.#waitingBytes + bytes > MAX_WAITING_BYTES) {
      throw later();
    }
    try {
      store.addCallbackBody(callback.sub_id, callback.relay, body, now());
    } catch (e) {
      // A full disk, a busy database: whatever it was, the relay has to come again.
      logger.error("callback body not stored", { sub: callback.sub_id, error: e });
      throw later();
    }
    this.#waitingBytes += bytes;
    metrics.inc("nostr_push_callback_bodies_stored_total");
    this.#work(callback.sub_id, callback.relay);
  }

  /**
   * At the start and every minute: lets go of what has waited too long, and works off what lies
   * here, a body that met a fault earlier included.
   */
  sweep(): void {
    const { store, now } = this.#d;
    const old = store.dropCallbackBodies(now() - KEEP_SECONDS, now());
    this.#drop("too_old", old);
    const waiting = store.waitingCallbackBodies();
    this.#waitingBytes = waiting.reduce((n, w) => n + w.bytes, 0);
    for (const { sub_id, relay } of waiting) {
      this.#work(sub_id, relay);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.all(this.#lanes.values());
  }

  #drop(reason: Dropped, n = 1): void {
    if (n > 0) {
      this.#d.metrics.inc("nostr_push_callback_bodies_dropped_total", { reason }, n);
    }
  }

  /** Drops a body that shows something wrong with the relay's calls, which the user can see. */
  #faulty(at: { sub_id: string; relay: string }, fault: CallbackFault): void {
    this.#d.store.setCallbackFault(at.sub_id, at.relay, fault);
    this.#drop(fault);
  }

  /**
   * Works off the bodies of a callback in the order they came, after the answer to the relay.
   * Each has a lane of its own: neither a slow relay nor somebody whose address is flooded
   * holds up anybody else.
   */
  #work(subId: string, relay: string): void {
    const key = `${subId} ${relay}`;
    if (this.#lanes.has(key)) {
      return;
    }
    const lane = new Promise((resolve) => setImmediate(resolve))
      .then(async () => {
        const { store, logger } = this.#d;
        let last = 0;
        while (!this.#stopped) {
          const row = store.nextCallbackBody(subId, relay, last);
          if (!row) {
            break;
          }
          last = row.id;
          try {
            // What is not settled stays for the next sweep, and the others go on.
            if (await this.#judge(row)) {
              store.deleteCallbackBody(row.id);
              this.#waitingBytes -= Buffer.byteLength(row.body);
            }
          } catch (e) {
            logger.error("callback body not worked off", { sub: row.sub_id, error: e });
          }
        }
      })
      .catch((e: unknown) => this.#d.logger.error("callback bodies not read", { error: e }))
      .finally(() => this.#lanes.delete(key));
    this.#lanes.set(key, lane);
  }

  /** Whether the relay may be asked for the event it called with. */
  #mayAsk(sub: SubscriptionRow, relay: string): boolean {
    return (
      this.#d.isAttached(relay) ||
      sub.relays.nip9a.some((a) => a.refetch && sameRelay(a.url, relay))
    );
  }

  /** Judges the event of a body. False: only later can it be told. */
  async #judge(row: CallbackBodyRow): Promise<boolean> {
    const { store, intake, ask } = this.#d;
    const { id, event: sent } = parseDelivery(row.body);
    // A signature takes a millisecond or two, and anybody can send a hundred wrong ones.
    await intake.turn();
    let sub = this.#active(row);
    let event = sent;
    let isPublic: IntakeContext["isPublic"] = sub && this.#mayAsk(sub, row.relay) ? "ask" : false;
    if (sub && (event === undefined || event === null)) {
      if (store.isSeen(sub.id, id)) {
        return true;
      }
      event = isPublic === "ask" ? await ask(row.relay, id) : null;
      if (event === undefined) {
        return false;
      }
      if (event === null) {
        this.#faulty(row, "no_event");
        return true;
      }
      isPublic = true;
      await intake.turn();
      sub = this.#active(row);
    }
    if (!sub) {
      store.missedWhileGone(row.sub_id, row.received_at);
      this.#drop("inactive");
      return true;
    }
    if ((event as Partial<NostrEvent>).id !== id || !verifyEvent(event)) {
      this.#faulty(row, "invalid");
      return true;
    }
    if (event.pubkey !== sub.pubkey && !tagValues(event, "p").includes(sub.pubkey)) {
      this.#faulty(row, "not_addressed");
      return true;
    }
    store.setCallbackFault(row.sub_id, row.relay, null);
    await intake.process(
      {
        sub,
        relay: row.relay,
        group: DM_KINDS.includes(event.kind) ? "dm" : "public",
        conn: "callback",
        isPublic,
        primary: false,
        phase: "live",
        checkpoint: undefined,
        receivedAt: row.received_at,
      },
      event,
    );
    return true;
  }

  #active(row: CallbackBodyRow): SubscriptionRow | undefined {
    const sub = this.#d.store.getSubscription(row.sub_id);
    return sub?.status === "active" ? sub : undefined;
  }
}
