/**
 * What relays post to callbacks (NIP-9A, GUIDE §1.5). A body is stored before the relay gets its
 * `200` and worked off afterwards, once: a restart in between loses nothing, and the ids already
 * seen keep a second copy from ringing twice.
 */
import {
  DM_KINDS,
  isLowerHex,
  type NostrEvent,
  tryNormalizeRelayUrl,
  verifyEvent,
} from "@nostr-push/protocol";
import type { CallbackBodyRow, CallbackRow, Store } from "./db.ts";
import { ApiError, badRequest } from "./http/errors.ts";
import type { Intake } from "./intake.ts";
import type { Logger } from "./log.ts";
import type { Metrics } from "./metrics.ts";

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
  metrics: Metrics;
  logger: Logger;
  now: () => number;
}

/** Why a body is dropped for good. */
type Dropped = "other_relay" | "inactive" | "no_event" | "invalid" | "too_old";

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
  /** Relays whose bodies are being worked off. */
  readonly #lanes = new Map<string, Promise<void>>();
  #waitingBytes = 0;
  #stopped = false;

  constructor(deps: InboxDeps) {
    this.#d = deps;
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
    const { store, metrics, logger } = this.#d;
    const { relay } = parseDelivery(text);
    if (tryNormalizeRelayUrl(relay) !== callback.relay) {
      this.#drop("other_relay");
      return;
    }
    if (callback.status !== "active") {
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
      store.addCallbackBody(callback.sub_id, callback.relay, body, this.#d.now());
    } catch (e) {
      // A full disk, a busy database: whatever it was, the relay has to come again.
      logger.error("callback body not stored", { sub: callback.sub_id, error: e });
      throw later();
    }
    this.#waitingBytes += bytes;
    metrics.inc("nostr_push_callback_bodies_stored_total");
    this.#work(callback.relay);
  }

  /**
   * At the start and every minute: lets go of what has waited too long, and works off what lies
   * here, a body that met a fault earlier included.
   */
  sweep(): void {
    const { store, now } = this.#d;
    const old = store.dropCallbackBodies(now() - KEEP_SECONDS, now());
    this.#drop("too_old", old);
    const { bytes, relays } = store.waitingCallbackBodies();
    this.#waitingBytes = bytes;
    for (const relay of relays) {
      this.#work(relay);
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

  /**
   * Works off the bodies of a relay in the order they came, after the answer to the relay. Each
   * relay has a lane of its own: what is slow about one holds up nobody else.
   */
  #work(relay: string): void {
    if (this.#lanes.has(relay)) {
      return;
    }
    const lane = new Promise((resolve) => setImmediate(resolve))
      .then(async () => {
        const { store, logger } = this.#d;
        let last = 0;
        while (!this.#stopped) {
          const row = store.nextCallbackBody(relay, last);
          if (!row) {
            break;
          }
          last = row.id;
          try {
            await this.#judge(row);
            store.deleteCallbackBody(row.id);
            this.#waitingBytes -= Buffer.byteLength(row.body);
          } catch (e) {
            // It stays for the next sweep, and the others go on.
            logger.error("callback body not worked off", { sub: row.sub_id, error: e });
          }
        }
      })
      .catch((e: unknown) => this.#d.logger.error("callback bodies not read", { error: e }))
      .finally(() => this.#lanes.delete(relay));
    this.#lanes.set(relay, lane);
  }

  async #judge(row: CallbackBodyRow): Promise<void> {
    const { store, intake } = this.#d;
    // A signature takes a millisecond or two, and anybody can send a hundred wrong ones.
    await intake.turn();
    const sub = store.getSubscription(row.sub_id);
    if (sub?.status !== "active") {
      this.#drop("inactive");
      return;
    }
    const { id, event } = parseDelivery(row.body);
    if (event === undefined || event === null) {
      this.#drop("no_event");
      return;
    }
    if ((event as Partial<NostrEvent>).id !== id || !verifyEvent(event)) {
      this.#drop("invalid");
      return;
    }
    await intake.process(
      {
        sub,
        relay: row.relay,
        group: DM_KINDS.includes(event.kind) ? "dm" : "public",
        conn: "callback",
        primary: false,
        phase: "live",
        checkpoint: undefined,
        receivedAt: row.received_at,
      },
      event,
    );
  }
}
