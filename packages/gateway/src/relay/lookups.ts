/**
 * Anonymous questions by event id on one connection (GUIDE §1.5, §1.6): may the public read this
 * event? Only an answer on the socket that was asked counts. As many are open at once as the
 * relay has room for; the others wait in order.
 */
import { type NostrEvent, verifyEvent } from "@nostr-push/protocol";
import type { RelayConnection } from "./connection.ts";

/** The event; `null` if the relay shows the public none; `undefined` if it did not say. */
export type Answer = NostrEvent | null | undefined;

interface Question {
  id: string;
  /** Generation of the socket it was sent on. */
  gen: number;
  resolve: (answer: Answer) => void;
  timer: NodeJS.Timeout | undefined;
}

export interface LookupsOptions {
  conn: RelayConnection;
  /** Questions that may be open at once. */
  room: () => number;
  timeoutMs: number;
  /** A question was settled: its place is free, before the next one takes it. */
  freed?: () => void;
  /** The time limit covers the wait for the socket and for a place too, not only the answer. */
  wholeWait?: boolean;
}

/** Refusals that say nothing about the event. */
const COME_AGAIN = /^(?:rate-limited|error):/;

export class Lookups {
  readonly #o: LookupsOptions;
  readonly #open = new Map<string, Question>();
  #queue: Question[] = [];
  #seq = 0;

  constructor(options: LookupsOptions) {
    this.#o = options;
  }

  /** Questions the relay has not answered. */
  get open(): number {
    return this.#open.size;
  }

  /** Questions that wait for a place. */
  get queued(): number {
    return this.#queue.length;
  }

  ask(id: string): Promise<Answer> {
    return new Promise((resolve) => {
      const q: Question = { id, gen: 0, resolve, timer: undefined };
      if (this.#o.wholeWait) {
        this.#limit(q);
      }
      this.#queue.push(q);
      this.pump();
    });
  }

  /** Sends what waits, as far as there is room. */
  pump(): void {
    const { conn, room } = this.#o;
    const places = room();
    while (conn.ready && this.#open.size < places && this.#queue.length > 0) {
      const q = this.#queue.shift() as Question;
      const reqId = `lk:${++this.#seq}`;
      q.gen = conn.generation;
      if (!this.#o.wholeWait) {
        this.#limit(q);
      }
      this.#open.set(reqId, q);
      conn.req(reqId, [{ ids: [q.id], limit: 1 }]);
    }
  }

  onEvent(reqId: string, raw: unknown): void {
    const q = this.#current(reqId);
    if (q && (raw as { id?: unknown })?.id === q.id && verifyEvent(raw)) {
      this.#settle(reqId, q, raw);
    }
  }

  onEose(reqId: string): void {
    const q = this.#current(reqId);
    if (q) {
      this.#settle(reqId, q, null);
    }
  }

  onClosed(reqId: string, message: string): void {
    const q = this.#open.get(reqId);
    if (q) {
      this.#settle(reqId, q, COME_AGAIN.test(message) ? undefined : null, true);
    }
  }

  /** The socket is gone, and nobody will answer. */
  drop(): void {
    const all = [...this.#open.values(), ...this.#queue];
    this.#open.clear();
    this.#queue = [];
    for (const q of all) {
      clearTimeout(q.timer);
      q.resolve(undefined);
    }
  }

  #current(reqId: string): Question | undefined {
    const q = this.#open.get(reqId);
    return q?.gen === this.#o.conn.generation ? q : undefined;
  }

  #limit(q: Question): void {
    q.timer = setTimeout(() => {
      const reqId = [...this.#open].find(([, o]) => o === q)?.[0];
      if (reqId !== undefined) {
        this.#settle(reqId, q, undefined);
        return;
      }
      this.#queue = this.#queue.filter((o) => o !== q);
      q.resolve(undefined);
    }, this.#o.timeoutMs);
    q.timer.unref();
  }

  #settle(reqId: string, q: Question, answer: Answer, closed = false): void {
    clearTimeout(q.timer);
    this.#open.delete(reqId);
    if (!closed) {
      this.#o.conn.close(reqId);
    }
    q.resolve(answer);
    this.#o.freed?.();
    this.pump();
  }
}
