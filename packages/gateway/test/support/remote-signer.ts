/**
 * A made-up remote signer (NIP-46): an app on somebody's phone that talks over fake relays. It allows
 * everything to whoever is connected, as careless ones do; what it is asked for is what counts.
 */
import {
  type EventTemplate,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { WebSocket } from "ws";
import type { TestRelay } from "./relay.ts";

export interface Asked {
  client: string;
  id: string;
  method: string;
  params: string[];
  event: NostrEvent;
}

export class MadeUpRemoteSigner {
  readonly pubkey: string;
  readonly asked: Asked[] = [];
  /** The secret of its address, good for one connection. */
  secret = "a-secret-for-one";
  /** Clients it knows. */
  readonly clients = new Set<string>();
  /** What it does with a question for a signature. `hold`: it answers when `release` is called. */
  does: "sign" | "hold" | "refuse" = "sign";
  /** What it does with everything else it is asked, by method: another answer, or none at all. */
  answers: Record<string, { result?: unknown; error?: string } | "nothing"> = {};
  /** A page its person has to open before it signs. */
  page: string | undefined;
  /** Signs another event than the one it was asked for. */
  instead: ((t: EventTemplate) => unknown) | undefined;
  readonly #sk = generateSecretKey();
  readonly #person: Uint8Array;
  readonly #seen = new Set<string>();
  #sockets: WebSocket[] = [];
  #held: (() => void)[] = [];

  /** `person`: the secret key it signs with. Its own is another. */
  constructor(person: Uint8Array) {
    this.#person = person;
    this.pubkey = getPublicKey(this.#sk);
  }

  address(...relays: (TestRelay | string)[]): string {
    const named = relays.map((r) => `relay=${encodeURIComponent(urlOf(r))}`);
    return `bunker://${this.pubkey}?${[...named, `secret=${this.secret}`].join("&")}`;
  }

  /** Opens the app: it listens at these relays, and works off what they have kept for it. */
  async wake(...relays: TestRelay[]): Promise<void> {
    for (const relay of relays) {
      const ws = new WebSocket(relay.url);
      this.#sockets.push(ws);
      await new Promise((resolve) => ws.once("open", resolve));
      ws.on("message", (data) => {
        const [type, , event] = JSON.parse(String(data)) as [string, string, NostrEvent];
        if (type === "EVENT") {
          this.#hear(event);
        }
      });
      ws.send(JSON.stringify(["REQ", "in", { kinds: [24133], "#p": [this.pubkey] }]));
    }
  }

  /** The phone sleeps: nothing gets to it. */
  sleep(): void {
    for (const ws of this.#sockets.splice(0)) {
      ws.terminate();
    }
  }

  /** Its person scans an address of a client (`nostrconnect://`). */
  scan(address: string): void {
    const url = new URL(address);
    this.clients.add(url.hostname);
    this.say(url.hostname, { id: "scanned", result: url.searchParams.get("secret") });
  }

  /** What it was asked of one kind. */
  of(method: string): Asked[] {
    return this.asked.filter((a) => a.method === method);
  }

  /** The challenges it was asked to sign. */
  get challenges(): string[] {
    return this.of("sign_event").map(
      (a) => (JSON.parse(a.params[0] as string) as EventTemplate).tags[1]?.[1] as string,
    );
  }

  /** Answers every signature it was asked for and left lying. */
  release(): number {
    const held = this.#held.splice(0);
    for (const answer of held) {
      answer();
    }
    return held.length;
  }

  say(client: string, message: object, sk = this.#sk): void {
    const event = sealedFor(client, message, sk);
    for (const ws of this.#sockets) {
      ws.send(JSON.stringify(["EVENT", event]));
    }
  }

  #hear(event: NostrEvent): void {
    if (this.#seen.has(event.id)) {
      return;
    }
    this.#seen.add(event.id);
    const until = Number(event.tags.find(([name]) => name === "expiration")?.[1]);
    if (until < unixNow()) {
      return;
    }
    const text = decrypt(event.content, getConversationKey(this.#sk, event.pubkey));
    const { id, method, params } = JSON.parse(text) as Omit<Asked, "client" | "event">;
    this.asked.push({ client: event.pubkey, id, method, params, event });
    const answer = (message: { result?: unknown; error?: string }) =>
      this.say(event.pubkey, { id, ...message });
    const other = this.answers[method];
    if (other !== undefined) {
      if (other !== "nothing") {
        answer(other);
      }
    } else if (method === "connect") {
      if (params[1] === this.secret) {
        this.secret = "used up";
        this.clients.add(event.pubkey);
        answer({ result: "ack" });
      } else {
        answer({ error: "invalid secret" });
      }
    } else if (!this.clients.has(event.pubkey)) {
      answer({ error: "who are you" });
    } else if (method === "get_public_key") {
      answer({ result: getPublicKey(this.#person) });
    } else if (method === "switch_relays") {
      answer({ result: "null" });
    } else if (method === "logout") {
      this.clients.delete(event.pubkey);
      answer({ result: "ack" });
    } else if (method === "sign_event") {
      this.#sign(params[0] as string, answer);
    }
  }

  #sign(text: string, answer: (message: { result?: unknown; error?: string }) => void): void {
    const template = JSON.parse(text) as EventTemplate;
    const sign = () =>
      answer({
        result: JSON.stringify(
          this.instead ? this.instead(template) : finalizeEvent(template, this.#person),
        ),
      });
    if (this.page !== undefined) {
      answer({ result: "auth_url", error: this.page });
    }
    if (this.does === "refuse") {
      answer({ error: "the person said no" });
    } else if (this.does === "hold" || this.page !== undefined) {
      this.#held.push(sign);
    } else {
      sign();
    }
  }
}

/** A message of a signer, from whoever has `sk`. */
export const sealedFor = (client: string, message: object, sk: Uint8Array): NostrEvent =>
  finalizeEvent(
    {
      kind: 24133,
      created_at: unixNow(),
      tags: [["p", client]],
      content: encrypt(JSON.stringify(message), getConversationKey(sk, client)),
    },
    sk,
  );

const urlOf = (r: TestRelay | string): string => (typeof r === "string" ? r : r.url);
