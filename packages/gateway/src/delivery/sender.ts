/**
 * Web Push delivery (GUIDE §1.6, §1.7): RFC 8291 `aes128gcm` + RFC 8292 VAPID, padding to
 * the payload budget, TTL/Urgency per category, deadline-bounded retries, `404/410 → gone`
 * (only for the current endpoint revision), `413 → one wake-only retry`, `429` backoff per
 * push-service host, never `gone` on `401/403` from a bridge.
 *
 * Concurrency: a pool of independent sends (each completes on its own) with a cap per push
 * host, so one slow or tarpitting host cannot stall deliveries to the others.
 */
import { base64urlDecode, matchPushOrigin, utf8Encode, wakePayload } from "@nostr-push/protocol";
import { encryptAes128gcm, paddedLength, vapidAuthorization } from "@nostr-push/protocol/webpush";
import type { GatewayConfig } from "../config.ts";
import type { QueueRow, Store, SubscriptionRow } from "../db.ts";
import { endpointHost, type Logger } from "../log.ts";
import type { Metrics } from "../metrics.ts";
import { retryAfterSeconds, safeRequest } from "../net.ts";

export interface PushResponse {
  status: number;
  retryAfter?: number;
}

export type PushTransport = (
  endpoint: string,
  headers: Record<string, string>,
  body: Uint8Array,
) => Promise<PushResponse>;

export const httpTransport =
  (allowInsecure: boolean): PushTransport =>
  async (endpoint, headers, body) => {
    const res = await safeRequest(endpoint, { method: "POST", headers, body }, { allowInsecure });
    const retryAfter = retryAfterSeconds(res.headers["retry-after"]);
    return retryAfter === undefined ? { status: res.status } : { status: res.status, retryAfter };
  };

export interface SenderDeps {
  store: Store;
  config: GatewayConfig;
  logger: Logger;
  metrics: Metrics;
  transport: PushTransport;
  now: () => number;
  /** Called when a subscription became `gone`. */
  onGone: (sub: SubscriptionRow) => void;
}

const MAX_AUTH_FAILURES = 3;
const DEFAULT_CONCURRENCY = 32;
const DEFAULT_PER_HOST = 4;

export class Sender {
  readonly #d: SenderDeps;
  readonly #inFlight = new Map<number, { host: string; done: Promise<void> }>();
  readonly #hostBackoff = new Map<string, number>();
  readonly #concurrency: number;
  readonly #perHost: number;
  #timer: NodeJS.Timeout | undefined;
  #stopped = true;

  constructor(deps: SenderDeps & { concurrency?: number; perHost?: number }) {
    this.#d = deps;
    this.#concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY;
    this.#perHost = deps.perHost ?? DEFAULT_PER_HOST;
  }

  start(): void {
    this.#stopped = false;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await Promise.allSettled([...this.#inFlight.values()].map((f) => f.done));
  }

  /** Wake the loop (a push was queued). */
  kick(): void {
    if (!this.#stopped) {
      this.#schedule(0);
    }
  }

  /** Sends in flight per host (tests, metrics). */
  inFlightHosts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const f of this.#inFlight.values()) {
      out.set(f.host, (out.get(f.host) ?? 0) + 1);
    }
    return out;
  }

  #schedule(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#pump(), ms);
    this.#timer.unref();
  }

  /** Starts as many due sends as the global and per-host caps allow; never waits on them. */
  #pump(): void {
    if (this.#stopped) {
      return;
    }
    try {
      const { store } = this.#d;
      const perHost = this.inFlightHosts();
      let free = this.#concurrency - this.#inFlight.size;
      if (free > 0) {
        const saturated = [...perHost].filter(([, n]) => n >= this.#perHost).map(([h]) => h);
        const due = store.dueQueueFair(
          this.#d.now(),
          free,
          this.#perHost,
          [...this.#inFlight.keys()],
          saturated,
        );
        for (const q of due) {
          if (free <= 0) {
            break;
          }
          const n = perHost.get(q.host) ?? 0;
          if (q.host !== "" && n >= this.#perHost) {
            continue;
          }
          perHost.set(q.host, n + 1);
          free--;
          const done = this.#sendOne(q).finally(() => {
            this.#inFlight.delete(q.id);
            this.kick();
          });
          this.#inFlight.set(q.id, { host: q.host, done });
        }
      }
    } catch (e) {
      this.#d.logger.error("sender loop failed", { error: e });
    }
    this.#schedule(this.#d.config.timing.senderPollMs);
  }

  /** Builds the plaintext for a queued push (wake-only when over budget or after 413). */
  #plaintext(q: QueueRow, sub: SubscriptionRow): string | undefined {
    const { store, config } = this.#d;
    if (q.kind === "coalesced") {
      // The count moves into the queue row once; retries and restarts send the same wake.
      return store.buildCoalesced(q.id, sub.id, (count) =>
        JSON.stringify(wakePayload(sub.pubkey, sub.id, count)),
      );
    }
    const payload = q.payload ?? JSON.stringify(wakePayload(sub.pubkey, sub.id));
    if (q.wake_retry || utf8Encode(payload).length + 1 > config.limits.max_payload_bytes) {
      return JSON.stringify(wakePayload(sub.pubkey, sub.id));
    }
    return payload;
  }

  async #sendOne(q: QueueRow): Promise<void> {
    const { store, config, metrics, logger } = this.#d;
    try {
      const now = this.#d.now();
      const sub = store.getSubscription(q.sub_id);
      if (!sub || sub.status === "gone") {
        store.deleteQueue(q.id);
        return;
      }
      if (sub.status === "pending_activation" && q.kind !== "control") {
        store.deleteQueue(q.id);
        return;
      }
      if (now >= q.deadline) {
        metrics.inc("nostr_push_pushes_total", { result: "expired" });
        store.deleteQueue(q.id);
        return;
      }
      if (q.category === "dm" && !config.dm) {
        // Queued while DM notifications were on (before a restart with them off): not sent,
        // not even as a wake. A coalesced wake has no category and carries only a count, so
        // it is still sent.
        metrics.inc("nostr_push_pushes_total", { result: "dm_off" });
        store.deleteQueue(q.id);
        return;
      }
      const host = endpointHost(sub.endpoint);
      const backoff = this.#hostBackoff.get(host) ?? 0;
      if (backoff > now) {
        store.updateQueue(q.id, { next_at: backoff });
        return;
      }
      const text = this.#plaintext(q, sub);
      if (text === undefined) {
        store.deleteQueue(q.id);
        return;
      }
      const plain = utf8Encode(text);
      const padded =
        paddedLength(plain.length, config.limits.max_payload_bytes) ?? plain.length + 1;
      const body = await encryptAes128gcm(
        plain,
        base64urlDecode(sub.p256dh),
        base64urlDecode(sub.auth),
        {
          paddedLength: padded,
        },
      );
      const ttl = Math.max(0, Math.min(q.ttl, q.deadline - now));
      const headers: Record<string, string> = {
        TTL: String(ttl),
        Urgency: q.urgency,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        Authorization: await vapidAuthorization(sub.endpoint, config.vapid, config.vapid.subject, {
          now,
        }),
      };
      const sentRev = sub.endpoint_rev;
      let res: PushResponse;
      try {
        res = await this.#d.transport(sub.endpoint, headers, body);
      } catch (e) {
        this.#retry(q, now, undefined, "network");
        logger.warn("push failed", { host, error: e, attempt: q.attempts + 1 });
        return;
      }
      this.#handle(q, sub, sentRev, host, res, now);
    } catch (e) {
      logger.error("push send error", { sub: q.sub_id, error: e });
      this.#retry(q, this.#d.now(), undefined, "error");
    }
  }

  #retry(q: QueueRow, now: number, retryAfter: number | undefined, result: string): void {
    const attempts = q.attempts + 1;
    const backoff =
      retryAfter ?? Math.min(3600, 5 * 2 ** (attempts - 1)) * (0.5 + Math.random() / 2);
    const nextAt = now + Math.ceil(backoff);
    this.#d.metrics.inc("nostr_push_pushes_total", { result });
    if (nextAt >= q.deadline) {
      this.#d.store.deleteQueue(q.id);
      return;
    }
    this.#d.store.updateQueue(q.id, { attempts, next_at: nextAt });
  }

  #handle(
    q: QueueRow,
    sub: SubscriptionRow,
    sentRev: number,
    host: string,
    res: PushResponse,
    now: number,
  ): void {
    const { store, config, metrics, logger } = this.#d;
    const s = res.status;
    const entry = matchPushOrigin(sub.endpoint, config.pushOrigins ?? []);
    // What no entry names came with a proof (`ACCEPT_BRIDGES`).
    const proofOrigin = entry ? entry.proof === true : config.acceptBridges;
    if (s >= 200 && s < 300) {
      metrics.inc("nostr_push_pushes_total", { result: "accepted" });
      store.tx(() => {
        store.deleteQueue(q.id);
        store.updateSubscription(sub.id, { last_delivery_at: now, auth_failures: 0 });
      });
      return;
    }
    if (s === 404 || s === 410) {
      metrics.inc("nostr_push_pushes_total", { result: "gone" });
      store.deleteQueue(q.id);
      const fresh = store.getSubscription(sub.id);
      // Ignore a late 410 for a replaced endpoint.
      if (fresh && fresh.endpoint_rev === sentRev && fresh.status !== "gone") {
        this.markGone(fresh);
      }
      return;
    }
    if (s === 413) {
      metrics.inc("nostr_push_pushes_total", { result: "too_large" });
      if (!q.wake_retry) {
        store.updateQueue(q.id, { wake_retry: 1, next_at: now });
      } else {
        store.deleteQueue(q.id);
      }
      return;
    }
    if (s === 429) {
      const wait = res.retryAfter ?? Math.min(3600, 5 * 2 ** q.attempts);
      if (!proofOrigin) {
        this.#hostBackoff.set(host, now + wait);
      }
      logger.warn("push rate limited", { host, ms: wait * 1000 });
      this.#retry(q, now, wait, "rate_limited");
      return;
    }
    if (s === 400 || s === 401 || s === 403) {
      metrics.inc("nostr_push_pushes_total", { result: "rejected" });
      store.deleteQueue(q.id);
      if (proofOrigin && s !== 400) {
        // A bridge's 401/403 means a VAPID problem, never `gone`.
        logger.warn("bridge refused delivery", { host, status: s });
        return;
      }
      const failures = store.incrementAuthFailures(sub.id);
      if (failures >= MAX_AUTH_FAILURES) {
        const fresh = store.getSubscription(sub.id);
        if (fresh && fresh.endpoint_rev === sentRev) {
          this.markGone(fresh);
        }
      }
      return;
    }
    logger.warn("push service error", { host, status: s });
    this.#retry(q, now, res.retryAfter, "server_error");
  }

  /** `gone`: stop sending and watching; keep id, token, settings until `expires_at`. */
  markGone(sub: SubscriptionRow): void {
    const { store, logger } = this.#d;
    store.tx(() => {
      store.updateSubscription(sub.id, { status: "gone" });
      store.db.prepare("DELETE FROM queue WHERE sub_id = ?").run(sub.id);
    });
    logger.info("subscription gone", { sub: sub.id, host: endpointHost(sub.endpoint) });
    this.#d.onGone({ ...sub, status: "gone" });
  }
}
