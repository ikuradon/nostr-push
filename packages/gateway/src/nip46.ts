/**
 * The line to a remote signer (NIP-46): questions to it and its answers, sealed for the two and passed on by
 * the signer's relays. `nostr-tools` has a client too, but that one opens sockets to any address,
 * numbers its questions in a row and reads only the newest socket, so only its encryption is used.
 *
 * The relays are strangers' like all others: public addresses, a bound for what they bring, and patience
 * with those that refuse (GUIDE §1.14). One connection to each stays open, and the question they hold is
 * sent again now and then: the answer is the sign of life, and a relay that lost the question has it back.
 */
import { randomBytes } from "node:crypto";
import {
  finalizeEvent,
  getPublicKey,
  isEventShape,
  type NostrEvent,
  unixNow,
  verifyEvent,
} from "@nostr-push/protocol";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import type { GatewayConfig } from "./config.ts";
import { MAX_PAYLOAD_CHARS } from "./private-mutes.ts";
import { type Guest, RelayConnection } from "./relay/connection.ts";
import type { Doors } from "./relay/doors.ts";
import { Inflow } from "./relay/inflow.ts";
import { Patience } from "./relay/patience.ts";
import { SignerRefused } from "./signer.ts";

export const NOSTR_CONNECT = 24133;

/**
 * All that is ever asked. A signer may be able to write as its person and to open their messages, and may
 * have allowed it: there is no word for that here.
 */
export type Method = "connect" | "get_public_key" | "sign_event" | "switch_relays" | "logout";

/** The subscription at each relay. */
const LISTEN = "signer";
/** A question that is sent once more is for a signer that is there now, and no pile for one that sleeps. */
const REMINDER_SECONDS = 60;
/** An address that a person could open. */
const LONGEST_PAGE = 2048;

export interface LineDeps {
  config: GatewayConfig;
  doors: Doors;
  now: () => number;
}

interface Contact {
  conn: RelayConnection;
  patience: Patience;
  /** It holds our question for answers, as far as it said on this connection. */
  up: boolean;
  /** It was asked to, and has not said so yet. */
  asked: boolean;
}

interface Question {
  /** As it is sent, before it is sealed. */
  text: string;
  /** What it is about, if it may have to be sent again. */
  about: string | undefined;
  /** When it is of no use any more (unix seconds). */
  until: number;
  resolve: (result: string) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** Where the signer wants its person to confirm something before it answers. */
  page: string | undefined;
}

interface Said {
  id: unknown;
  result: unknown;
  error: unknown;
}

const open = (content: string, key: Uint8Array): Said | undefined => {
  if (content.length > MAX_PAYLOAD_CHARS) {
    return undefined;
  }
  try {
    const { id, result, error } = JSON.parse(decrypt(content, key)) as Said;
    return { id, result, error };
  } catch {
    // The reason may quote what was sealed.
    return undefined;
  }
};

const pageOf = (text: unknown): string | undefined => {
  if (typeof text !== "string" || text.length > LONGEST_PAGE || !URL.canParse(text)) {
    return undefined;
  }
  const { protocol, href } = new URL(text);
  return protocol === "https:" ? href : undefined;
};

export class SignerLine {
  readonly clientPubkey: string;
  readonly #d: LineDeps;
  readonly #clientKey: Uint8Array;
  readonly #contacts = new Map<string, Contact>();
  readonly #questions = new Map<string, Question>();
  readonly #pulse: NodeJS.Timeout;
  /** Whom we talk with. Absent while an address of ours waits for the signer that has its secret. */
  #signer: { pubkey: string; key: Uint8Array } | undefined;
  #expected: { secret: string; found: (pubkey: string) => void; nobody: () => void } | undefined;
  /** The relays the signer wants to be asked at. Others are left once one of these is there. */
  #relays: readonly string[] = [];
  #stopped = false;

  constructor(deps: LineDeps, clientKey: Uint8Array, relays: readonly string[], signer?: string) {
    this.#d = deps;
    this.#clientKey = clientKey;
    this.clientPubkey = getPublicKey(clientKey);
    if (signer !== undefined) {
      this.#setSigner(signer);
    }
    this.moveTo(relays);
    this.#pulse = setInterval(
      () => this.#listenAgain(),
      deps.config.timing.probeIntervalSeconds * 1000,
    );
    this.#pulse.unref();
  }

  /** Throws for a pubkey that is none. */
  #setSigner(pubkey: string): void {
    this.#signer = { pubkey, key: getConversationKey(this.#clientKey, pubkey) };
  }

  /** Whether a question would get to the signer's relays now. */
  get reachable(): boolean {
    return this.#up().length > 0;
  }

  async whenReachable(forMs: number): Promise<boolean> {
    const until = performance.now() + forMs;
    while (!this.reachable && !this.#stopped && performance.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.reachable;
  }

  /** The page that an open question waits for, to be shown to the person. Nothing here opens it. */
  get page(): string | undefined {
    return [...this.#questions.values()].findLast((q) => q.page !== undefined)?.page;
  }

  /**
   * Asks the signer. Rejects with `SignerRefused` if it answers with an error; any other failure is no
   * answer. The question says until when it is of use: relays that keep such events for a phone that
   * sleeps have no pile of old ones for it. `about`: for `remind`.
   */
  ask(method: Method, params: readonly string[], forMs: number, about?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.#signer || !this.reachable) {
        reject(new Error("the signer cannot be reached"));
        return;
      }
      const id = randomBytes(16).toString("hex");
      const timer = setTimeout(
        () => this.#settle(id, (q) => q.reject(new Error("no answer"))),
        forMs,
      );
      timer.unref();
      const text = JSON.stringify({ id, method, params });
      const until = unixNow() + Math.ceil(forMs / 1000);
      const question = { text, about, until, resolve, reject, timer, page: undefined };
      this.#questions.set(id, question);
      this.#send(question);
    });
  }

  /**
   * Sends the newest open question about something once more. It keeps its number, by which a signer that has
   * it already knows it, but it is another event: some relays pass the same one on only once.
   */
  remind(about: string): void {
    const question = [...this.#questions.values()].findLast((q) => q.about === about);
    if (question) {
      this.#send({ ...question, until: Math.min(question.until, unixNow() + REMINDER_SECONDS) });
    }
  }

  #send({ text, until }: Pick<Question, "text" | "until">): void {
    const to = this.#signer;
    if (!to) {
      return;
    }
    const event = finalizeEvent(
      {
        kind: NOSTR_CONNECT,
        created_at: unixNow(),
        tags: [
          ["p", to.pubkey],
          ["expiration", String(until)],
        ],
        content: encrypt(text, to.key),
      },
      this.#clientKey,
    );
    for (const { conn } of this.#up()) {
      conn.send(["EVENT", event]);
    }
  }

  /** The signer that answers with this secret, whoever it is; the secret is good for one. */
  expect(secret: string, forMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const nobody = () => {
        clearTimeout(timer);
        this.#expected = undefined;
        reject(new Error("nobody came"));
      };
      const timer = setTimeout(nobody, forMs);
      timer.unref();
      const found = (pubkey: string) => {
        clearTimeout(timer);
        this.#expected = undefined;
        resolve(pubkey);
      };
      this.#expected = { secret, found, nobody };
    });
  }

  /** From now on the signer is asked at these relays. */
  moveTo(relays: readonly string[]): void {
    this.#relays = [...relays];
    for (const url of relays) {
      if (!this.#contacts.has(url)) {
        this.#contacts.set(url, this.#contact(url));
        this.#contacts.get(url)?.conn.start();
      }
    }
    this.#tidy();
  }

  /** The person is here now: relays that were left alone for a while are tried at once. */
  wake(): void {
    for (const { conn, patience } of this.#contacts.values()) {
      if (!conn.ready) {
        patience.until = 0;
      }
    }
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#pulse);
    for (const { conn } of this.#contacts.values()) {
      conn.stop();
    }
    this.#contacts.clear();
    for (const id of [...this.#questions.keys()]) {
      this.#settle(id, (q) => q.reject(new Error("stopped")));
    }
    this.#expected?.nobody();
  }

  /** Those that can be asked, and of these the ones the signer prefers. */
  #up(): Contact[] {
    const up = [...this.#contacts].filter(([, c]) => c.up && c.conn.ready);
    const wanted = up.filter(([url]) => this.#relays.includes(url));
    return (wanted.length > 0 ? wanted : up).map(([, c]) => c);
  }

  #contact(url: string): Contact {
    const { config, doors, now } = this.#d;
    const patience = new Patience(true, now);
    const { guest: bounds } = config;
    const guest: Guest = {
      patience,
      inflow: new Inflow({
        events: bounds.eventsPerSecond,
        bytes: bounds.bytesPerSecond,
        answered: bounds.answeredEvents,
      }),
      maxEventBytes: bounds.eventBytes,
      floodMs: bounds.floodSeconds * 1000,
      onDropped: () => {},
      onRefused: (state, retryAfter) => patience.refused(state, retryAfter),
    };
    const { allowInsecureEndpoints: allowPrivate, userAgent } = config;
    const down = () => {
      contact.up = false;
      contact.asked = false;
    };
    const conn = new RelayConnection(
      // Without a logger and with nobody to sign in as: the log does not say whose signer is where.
      { url, label: "anon", allowPrivate, userAgent, guest, doors },
      {
        onOpen: down,
        onReady: () => this.#listen(contact),
        onAuthFailed: () => {},
        onEvent: (_id, raw) => this.#hear(raw),
        onEose: () => {
          contact.up = true;
          contact.asked = false;
          this.#tidy();
        },
        onClosed: (_id, message) => {
          down();
          patience.refused({ state: "rejected", message });
          conn.hangUp();
        },
        onDisconnect: down,
      },
    );
    const contact: Contact = { conn, patience, up: false, asked: false };
    return contact;
  }

  #listen(contact: Contact): void {
    const from = this.#signer ? { authors: [this.#signer.pubkey] } : {};
    contact.asked = true;
    // Only what comes from now on: an answer is for a question that is open.
    contact.conn.req(LISTEN, [
      { kinds: [NOSTR_CONNECT], ...from, "#p": [this.clientPubkey], limit: 0 },
    ]);
  }

  #listenAgain(): void {
    for (const contact of this.#contacts.values()) {
      if (contact.asked) {
        // Silent since the last time.
        contact.conn.reconnect();
      } else if (contact.conn.ready) {
        this.#listen(contact);
      }
    }
  }

  /** Leaves the relays the signer has left, once it can be asked elsewhere and owes no answer there. */
  #tidy(): void {
    const { size } = this.#questions;
    if (size > 0 || !this.#relays.some((url) => this.#contacts.get(url)?.up)) {
      return;
    }
    for (const [url, { conn }] of [...this.#contacts]) {
      if (!this.#relays.includes(url)) {
        this.#contacts.delete(url);
        conn.stop();
      }
    }
  }

  #settle(id: string, how: (q: Question) => void): void {
    const question = this.#questions.get(id);
    if (question) {
      this.#questions.delete(id);
      clearTimeout(question.timer);
      how(question);
      this.#tidy();
    }
  }

  /** True for an answer to an open question. */
  #hear(raw: unknown): boolean {
    if (
      !isEventShape(raw) ||
      raw.kind !== NOSTR_CONNECT ||
      !raw.tags.some(([name, value]) => name === "p" && value === this.clientPubkey) ||
      (this.#signer ? raw.pubkey !== this.#signer.pubkey : !this.#expected) ||
      !verifyEvent(raw)
    ) {
      return false;
    }
    if (!this.#signer) {
      return this.#meet(raw);
    }
    const { id, result, error } = open(raw.content, this.#signer.key) ?? {};
    const question = typeof id === "string" ? this.#questions.get(id) : undefined;
    if (!question) {
      return false;
    }
    if (result === "auth_url") {
      question.page = pageOf(error);
      return true;
    }
    this.#settle(id as string, (q) => {
      if (typeof error === "string" && error !== "") {
        // Not its words: they may repeat what it was asked.
        q.reject(new SignerRefused("the signer said no"));
      } else if (typeof result === "string") {
        q.resolve(result);
      } else {
        q.reject(new Error("an answer without a result"));
      }
    });
    return true;
  }

  /** Somebody answers an address of ours. Anybody can see at the relay that it waits, but not its secret. */
  #meet({ pubkey, content }: NostrEvent): boolean {
    let key: Uint8Array;
    try {
      key = getConversationKey(this.#clientKey, pubkey);
    } catch {
      return false;
    }
    if (!this.#expected || open(content, key)?.result !== this.#expected.secret) {
      return false;
    }
    const { found } = this.#expected;
    this.#setSigner(pubkey);
    for (const contact of this.#contacts.values()) {
      if (contact.conn.ready) {
        this.#listen(contact);
      }
    }
    found(pubkey);
    return true;
  }
}
