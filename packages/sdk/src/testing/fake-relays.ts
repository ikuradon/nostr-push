/**
 * In-memory relays behind a WebSocket-compatible class (both `on*` properties and
 * `addEventListener`), usable by the built-in fetcher and by rx-nostr, NDK and nostr-tools.
 * Relays are keyed by their exact endpoint (the SDK's URL normalisation: path and query kept
 * byte for byte). Records every frame a client sends. NIP-11 documents are served by `fetch`.
 * Test-framework-agnostic.
 */
import {
  firstTag,
  type NostrEvent,
  randomId,
  tagValues,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import type { Nip9aHooks, PublishAnswer } from "../nip9a/types.ts";
import type { EventFetcher } from "../relays.ts";
import { builtinFetcher } from "../ws-fetcher.ts";

export interface FakeRelayBehaviour {
  /** Events served for a matching REQ (`ids`, `kinds`, `authors`, `limit`); may be invalid ones. */
  events?: unknown[];
  /** Raw frames sent after the REQ, before the events (`$sub` is replaced by the sub id). */
  frames?: unknown[];
  /** Answers every REQ with `AUTH` and `CLOSED auth-required:` (and never serves). */
  authRequired?: boolean;
  /** Answers every REQ with `CLOSED <reason>`. */
  closed?: string;
  /** Never sends EOSE. */
  silent?: boolean;
  /** Answers a REQ after this many ms (default 0). */
  delayMs?: number;
  /** The connection fails. */
  refuse?: boolean;
  /** Opening a socket throws (as `new WebSocket` does for a blocked URL). */
  throws?: boolean;
  /** `fetcher` reports this relay's events as coming from here (a misbehaving fetcher). */
  reportAs?: string;
  /**
   * NIP-11 document (served by `fetch` at the relay's HTTP URL). `{ supported_nips: ["9a"] }`
   * makes it a relay that calls push servers (NIP-9A).
   */
  nip11?: unknown;
  /**
   * What the relay answers to an event given to `publish` instead of checking the callback:
   * its `OK`, or `silent` for no answer at all.
   */
  onPublish?: PublishAnswer | "silent";
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

type Handler = (event: { data?: unknown; code?: number; reason?: string }) => void;

const matches = (f: Record<string, unknown>, e: unknown): boolean => {
  const v = (e ?? {}) as { id?: unknown; kind?: unknown; pubkey?: unknown };
  const has = (key: string, value: unknown) =>
    !Array.isArray(f[key]) || (f[key] as unknown[]).includes(value);
  return has("ids", v.id) && has("kinds", v.kind) && has("authors", v.pubkey);
};

export class FakeRelays {
  readonly relays = new Map<string, FakeRelayBehaviour>();
  /** Frames clients sent, in order. */
  readonly sent: { relay: string; frame: unknown }[] = [];
  /** URLs sockets were opened to. */
  readonly opened: string[] = [];
  /** Sockets still open. */
  readonly live = new Set<FakeSocketBase>();
  /** NIP-11 requests (URL and `Accept`). */
  readonly nip11Requests: { url: string; accept: string | null }[] = [];
  /** Most sockets open at once. */
  maxOpen = 0;
  /** What was given to `publish`, in order. */
  readonly published: { relay: string; event: NostrEvent; interactive: boolean }[] = [];
  /** How the relays reach the gateway's addresses (`createTestPush` sets it). */
  reach: typeof fetch = async () => new Response(null, { status: 404 });
  readonly #held = new Map<string, Map<string, NostrEvent>>();

  /** Adds or replaces a relay (URL normalised). */
  set(url: string, behaviour: FakeRelayBehaviour = {}): this {
    this.relays.set(tryNormalizeRelayUrl(url) ?? url, behaviour);
    return this;
  }

  /** REQ frames sent to `relay` (normalised). */
  reqs(relay?: string): unknown[][] {
    const r = relay === undefined ? undefined : (tryNormalizeRelayUrl(relay) ?? relay);
    return this.sent
      .filter((s) => (r === undefined || s.relay === r) && (s.frame as unknown[])[0] === "REQ")
      .map((s) => s.frame as unknown[]);
  }

  /** Frames of a type sent by clients. */
  frames(type: string): { relay: string; frame: unknown[] }[] {
    return this.sent
      .filter((s) => (s.frame as unknown[])[0] === type)
      .map((s) => ({ relay: s.relay, frame: s.frame as unknown[] }));
  }

  /** A `WebSocket` class for libraries (`websocketCtor`, `websocketImplementation`, global). */
  readonly WebSocket: new (url: string) => FakeSocketBase = (() => {
    const relays = this;
    return class FakeSocket extends FakeSocketBase {
      constructor(url: string) {
        super(relays, url);
      }
    };
  })();

  /** A socket factory for the built-in fetcher (`webSocket` option / platform seam). */
  readonly open = (url: string): FakeSocketBase => new this.WebSocket(url);

  /**
   * An `EventFetcher` on these relays: the SDK's built-in one over the fake sockets, except that
   * a relay's `reportAs` replaces the source it reports.
   */
  get fetcher(): EventFetcher {
    const relays = this.relays;
    const inner = builtinFetcher({ webSocket: this.open });
    return {
      query: async function* (filter, asked, opts) {
        for await (const c of inner.query(filter, asked, opts)) {
          const as = relays.get(tryNormalizeRelayUrl(c.relay) ?? c.relay)?.reportAs;
          yield as === undefined ? c : { ...c, relay: as };
        }
      },
    };
  }

  /**
   * The `publish` hook of `@nostr-push/sdk/nip9a`: the relay takes a registration as NIP-9A
   * says, that is once its callback answered the challenge.
   */
  readonly publish: Nip9aHooks["publish"] = async (url, event, { interactive, signal }) => {
    const relay = tryNormalizeRelayUrl(url) ?? url;
    this.published.push({ relay, event, interactive });
    const behaviour = this.relays.get(relay);
    if (!behaviour || behaviour.onPublish === "silent") {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("no answer")));
      });
    }
    if (behaviour.onPublish) {
      return behaviour.onPublish;
    }
    const challenge = randomId(128);
    const res = await this.reach(`${firstTag(event, "callback")?.[1]}?challenge=${challenge}`);
    if (!res.ok || (await res.text()) !== challenge) {
      return { ok: false, message: "error: the callback did not answer the challenge" };
    }
    const d = firstTag(event, "d")?.[1] ?? "";
    const held = this.#held.get(relay) ?? new Map<string, NostrEvent>();
    if ((held.get(d)?.created_at ?? 0) > event.created_at) {
      return { ok: false, message: "invalid: a newer one is here" };
    }
    this.#held.set(relay, held.set(d, event));
    return { ok: true, message: "" };
  };

  /** The `readBack` hook, for an app that is signed in at the relay as the author. */
  readonly readBack: NonNullable<Nip9aHooks["readBack"]> = async (url, filter) =>
    this.registrations(url).find((e) => filter["#d"].includes(firstTag(e, "d")?.[1] ?? "")) ?? null;

  /** The registrations (`kind:30390`) `relay` holds. */
  registrations(relay: string): NostrEvent[] {
    return [...(this.#held.get(tryNormalizeRelayUrl(relay) ?? relay)?.values() ?? [])];
  }

  /**
   * `event` arrives at `relay`, which calls everybody whose registration it matches and forgets
   * a registration answered with `404`. Resolves to the answers.
   */
  async call(relay: string, event: NostrEvent): Promise<number[]> {
    const url = tryNormalizeRelayUrl(relay) ?? relay;
    const answers: number[] = [];
    for (const held of this.registrations(url)) {
      const wanted = tagValues(held, "filter").some((f) => {
        const filter = JSON.parse(f) as { kinds: number[]; "#p": string[] };
        return (
          filter.kinds.includes(event.kind) &&
          tagValues(event, "p").some((p) => filter["#p"].includes(p))
        );
      });
      if (!wanted || event.pubkey === held.pubkey) {
        continue;
      }
      const res = await this.reach(firstTag(held, "callback")?.[1] ?? "", {
        method: "POST",
        body: JSON.stringify({ id: event.id, relay: url, event }),
      });
      answers.push(res.status);
      if (res.status === 404) {
        this.#held.get(url)?.delete(firstTag(held, "d")?.[1] ?? "");
      }
    }
    return answers;
  }

  /** Serves NIP-11 documents; other requests get a 404. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const accept = new Headers(init?.headers).get("accept");
    this.nip11Requests.push({ url, accept });
    const relay = tryNormalizeRelayUrl(url.replace(/^http/, "ws"));
    const doc = relay ? this.relays.get(relay)?.nip11 : undefined;
    if (doc === undefined || accept !== "application/nostr+json") {
      return new Response("not found", { status: 404 });
    }
    return new Response(JSON.stringify(doc), {
      status: 200,
      headers: { "Content-Type": "application/nostr+json" },
    });
  };
}

export class FakeSocketBase {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readonly url: string;
  readonly relay: string;
  readyState = CONNECTING;
  binaryType = "blob";
  protocol = "";
  extensions = "";
  bufferedAmount = 0;
  onopen: Handler | null = null;
  onmessage: Handler | null = null;
  onclose: Handler | null = null;
  onerror: Handler | null = null;
  readonly #listeners = new Map<string, Set<Handler>>();
  readonly #net: FakeRelays;

  constructor(net: FakeRelays, url: string) {
    this.#net = net;
    this.url = url;
    this.relay = tryNormalizeRelayUrl(url) ?? url;
    net.opened.push(this.relay);
    const behaviour = net.relays.get(this.relay);
    if (behaviour?.throws) {
      throw new DOMException("blocked", "SecurityError");
    }
    setTimeout(() => {
      if (this.readyState !== CONNECTING) {
        return;
      }
      if (!behaviour || behaviour.refuse) {
        this.#fire("error", {});
        this.#closed();
        return;
      }
      this.readyState = OPEN;
      net.live.add(this);
      net.maxOpen = Math.max(net.maxOpen, net.live.size);
      this.#fire("open", {});
    }, 0);
  }

  addEventListener(type: string, listener: Handler): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Handler): void {
    this.#listeners.get(type)?.delete(listener);
  }

  #fire(type: string, event: { data?: unknown; code?: number; reason?: string }): void {
    const prop = (this as unknown as Record<string, Handler | null>)[`on${type}`];
    prop?.call(this, event);
    for (const l of [...(this.#listeners.get(type) ?? [])]) {
      l.call(this, event);
    }
  }

  #closed(): void {
    if (this.readyState === CLOSED) {
      return;
    }
    this.readyState = CLOSED;
    this.#net.live.delete(this);
    this.#fire("close", { code: 1000, reason: "" });
  }

  /** Sends a frame from the relay to the client (string as is, else JSON). */
  receive(frame: unknown): void {
    this.receiveRaw(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** Delivers `data` as a message as it is (e.g. binary). */
  receiveRaw(data: unknown): void {
    if (this.readyState === OPEN) {
      this.#fire("message", { data });
    }
  }

  send(data: string): void {
    if (this.readyState === CONNECTING) {
      throw new DOMException("still connecting", "InvalidStateError");
    }
    if (this.readyState !== OPEN) {
      return; // Like a browser: data sent after close is discarded.
    }
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      frame = data;
    }
    this.#net.sent.push({ relay: this.relay, frame });
    if (!Array.isArray(frame) || frame[0] !== "REQ") {
      return;
    }
    const sub = frame[1] as string;
    const filters = frame.slice(2) as Record<string, unknown>[];
    const b = this.#net.relays.get(this.relay) ?? {};
    setTimeout(() => {
      if (b.authRequired) {
        this.receive(["AUTH", "challenge-123"]);
        this.receive(["CLOSED", sub, "auth-required: this relay needs NIP-42"]);
        return;
      }
      if (b.closed !== undefined) {
        this.receive(["CLOSED", sub, b.closed]);
        return;
      }
      for (const f of b.frames ?? []) {
        this.receive(
          typeof f === "string"
            ? f.replaceAll("$sub", sub)
            : JSON.parse(JSON.stringify(f).replaceAll("$sub", sub)),
        );
      }
      for (const filter of filters) {
        const limit = typeof filter.limit === "number" ? filter.limit : Number.POSITIVE_INFINITY;
        const found = (b.events ?? []).filter((e) => matches(filter, e)).slice(0, limit);
        for (const e of found) {
          this.receive(["EVENT", sub, e]);
        }
      }
      if (!b.silent) {
        this.receive(["EOSE", sub]);
      }
    }, b.delayMs ?? 0);
  }

  close(): void {
    if (this.readyState === CLOSED || this.readyState === CLOSING) {
      return;
    }
    this.readyState = CLOSING;
    setTimeout(() => this.#closed(), 0);
  }
}

/**
 * Fake relays: `{ url: events }` or `{ url: behaviour }` (events that fail verification and
 * frames of any kind are served as they are). `.fetcher` queries them, `.open` is the
 * `webSocket` platform seam, `.fetch` serves the NIP-11 documents (`nip11`).
 */
export const fakeRelays = (
  relays: Record<string, unknown[] | FakeRelayBehaviour> = {},
): FakeRelays => {
  const net = new FakeRelays();
  for (const [url, value] of Object.entries(relays)) {
    net.set(url, Array.isArray(value) ? { events: value } : value);
  }
  return net;
};

/** `event` with other content under the same id and signature: it must be rejected. */
export const tamperedEvent = (event: NostrEvent): NostrEvent => ({
  ...event,
  content: `${event.content} (tampered)`,
});
