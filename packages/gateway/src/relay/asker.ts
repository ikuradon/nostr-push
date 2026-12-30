/**
 * Asks relays that call the gateway (NIP-9A) for one event by its id, as anybody could (GUIDE
 * §1.5). No connection stays: one is opened for a question and closed soon after the last, and an
 * `AUTH` is never answered. Users name these relays, so the operator's exceptions for attached
 * ones do not hold for them.
 */
import type { NostrEvent } from "@nostr-push/protocol";
import { RelayConnection } from "./connection.ts";
import type { Doors } from "./doors.ts";
import { type Answer, Lookups } from "./lookups.ts";

/** Connections open at once. */
export const MAX_ASKED = 20;
/** What a relay may send for one question: far more than an event, too little to keep us busy. */
const ALLOWANCE = 1024 * 1024;
/** Answers remembered for each relay. */
const MAX_KNOWN = 1000;

export interface AskerOptions {
  timeoutMs: number;
  /** How long a connection outlives its last question, and a relay that was silent is left alone. */
  lingerMs: number;
  /** Questions open at once at one relay. */
  concurrency: number;
  /** Development and tests only: `ws:` and private addresses. */
  allowPrivate: boolean;
  /** Relays that are never asked. */
  blocked?: (relay: string) => boolean;
  userAgent?: string | undefined;
  doors?: Doors | undefined;
}

/** A relay asked lately. */
interface Contact {
  conn: RelayConnection;
  lookups: Lookups;
  /** Questions under way: a post for many users is asked for once. */
  asked: Map<string, Promise<Answer>>;
  /** Whether the public may read an event, by id. */
  known: Map<string, boolean>;
  answeredAt: number;
  /** Closed after it gave no answer, and not to be asked. */
  resting: boolean;
  /** Ends the contact. */
  timer: NodeJS.Timeout | undefined;
}

export class Asker {
  readonly #o: AskerOptions;
  readonly #contacts = new Map<string, Contact>();

  constructor(options: AskerOptions) {
    this.#o = options;
  }

  /** Whether everybody may read an event at `relay`, as far as it says. */
  async isPublic(relay: string, id: string): Promise<boolean> {
    return (
      this.#contacts.get(relay)?.known.get(id) ?? ((await this.event(relay, id)) ?? null) !== null
    );
  }

  async event(relay: string, id: string): Promise<Answer> {
    if (this.#o.blocked?.(relay)) {
      return null;
    }
    const contact = this.#contacts.get(relay) ?? this.#open(relay);
    if (!contact) {
      return undefined;
    }
    if (contact.resting) {
      return silence(contact);
    }
    const under = contact.asked.get(id) ?? this.#ask(relay, contact, id);
    contact.asked.set(id, under);
    return under;
  }

  stop(): void {
    for (const relay of [...this.#contacts.keys()]) {
      this.#end(relay);
    }
  }

  async #ask(relay: string, contact: Contact, id: string): Promise<Answer> {
    clearTimeout(contact.timer);
    contact.conn.allowance = ALLOWANCE * (contact.asked.size + 1);
    const since = performance.now();
    const answer = await contact.lookups.ask(id);
    contact.asked.delete(id);
    if (this.#contacts.get(relay) !== contact) {
      return answer;
    }
    if (answer !== undefined) {
      contact.answeredAt = performance.now();
      if (contact.known.size >= MAX_KNOWN) {
        contact.known.clear();
      }
      contact.known.set(id, answer !== null);
    } else if (contact.answeredAt < since && !contact.resting) {
      // Not only this question waited too long: nobody else shall wait for this relay now.
      this.#rest(relay, contact);
    }
    if (contact.asked.size === 0) {
      this.#endLater(relay, contact);
    }
    return answer === undefined ? silence(contact) : answer;
  }

  #open(relay: string): Contact | undefined {
    const open = [...this.#contacts].filter(([, c]) => !c.resting);
    if (open.length >= MAX_ASKED) {
      const idle = open.find(([, c]) => c.asked.size === 0);
      if (!idle) {
        return undefined;
      }
      this.#end(idle[0]);
    }
    const { allowPrivate, userAgent, doors } = this.#o;
    const conn = new RelayConnection(
      { url: relay, label: "anon", allowPrivate, userAgent, doors },
      {
        onOpen: () => {},
        onReady: () => contact.lookups.pump(),
        onAuthFailed: () => {},
        onEvent: (reqId, raw) => contact.lookups.onEvent(reqId, raw),
        onEose: (reqId) => contact.lookups.onEose(reqId),
        onClosed: (reqId, message) => contact.lookups.onClosed(reqId, message),
        // A relay that hangs up on a silent line has done nothing wrong.
        onDisconnect: () =>
          contact.asked.size > 0 ? this.#rest(relay, contact) : this.#end(relay),
      },
    );
    const { timeoutMs, concurrency } = this.#o;
    const contact: Contact = {
      conn,
      lookups: new Lookups({ conn, room: () => concurrency, timeoutMs, wholeWait: true }),
      asked: new Map(),
      known: new Map(),
      answeredAt: 0,
      resting: false,
      timer: undefined,
    };
    this.#contacts.set(relay, contact);
    conn.start();
    if (conn.refused !== null) {
      this.#rest(relay, contact);
    }
    return contact;
  }

  /** Hangs up and leaves the relay alone for a while; what it was asked has no answer. */
  #rest(relay: string, contact: Contact): void {
    contact.resting = true;
    contact.conn.stop(true);
    contact.lookups.drop();
    this.#endLater(relay, contact);
  }

  #endLater(relay: string, contact: Contact): void {
    clearTimeout(contact.timer);
    contact.timer = setTimeout(() => this.#end(relay), this.#o.lingerMs);
    contact.timer.unref();
  }

  #end(relay: string): void {
    const contact = this.#contacts.get(relay);
    if (contact) {
      this.#contacts.delete(relay);
      clearTimeout(contact.timer);
      contact.conn.stop();
      contact.lookups.drop();
    }
  }
}

/** A relay at an address that is not allowed will never answer; any other may later. */
const silence = (contact: Contact): NostrEvent | null | undefined =>
  contact.conn.refused === null ? undefined : null;
