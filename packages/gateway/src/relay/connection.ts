/**
 * One WebSocket connection to a relay (NIP-01), optionally authenticating with NIP-42 as
 * the gateway key. Reconnects with backoff.
 *
 * Network policy (as for push endpoints): `wss:` only, and the socket connects to an address
 * resolved and checked against the private ranges. `allowPrivate` is the operator's explicit
 * exception for a colocated relay (`ALLOW_PRIVATE_RELAYS=1`); it also permits `ws:`.
 */
import { isIP } from "node:net";
import { type EventTemplate, KIND, type NostrEvent, unixNow } from "@nostr-push/protocol";
import WebSocket from "ws";
import type { Logger } from "../log.ts";
import { checkedLookup, isPrivateAddress } from "../net.ts";

export type Filter = Record<string, unknown>;

export interface ConnectionHandlers {
  onOpen(): void;
  /** REQs may be sent: open, and authenticated or no AUTH challenge arrived in time. */
  onReady(): void;
  onAuthFailed(message: string): void;
  /** An AUTH challenge arrived (privileged connections; `ready`: REQs were already sent). */
  onChallenge?(ready: boolean): void;
  onEvent(subId: string, event: unknown): void;
  onEose(subId: string): void;
  onClosed(subId: string, message: string): void;
  onDisconnect(): void;
}

export interface ConnectionOptions {
  url: string;
  /** Signs the NIP-42 AUTH event; absent for anonymous connections. */
  signAuth?: (t: EventTemplate) => NostrEvent;
  logger: Logger;
  label: "anon" | "priv";
  /** How long a privileged connection waits for an AUTH challenge before REQs (ms). */
  authWaitMs?: number;
  /** Operator exception: allow `ws:` and private addresses (colocated relay). */
  allowPrivate?: boolean;
}

export class RelayRefused extends Error {}

/** Checks a relay URL against the connection policy (throws `RelayRefused`). */
export const checkRelayUrl = (url: string, allowPrivate: boolean): URL => {
  const u = new URL(url);
  if (u.protocol !== "wss:" && !(allowPrivate && u.protocol === "ws:")) {
    throw new RelayRefused("relay URL must be wss:");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && isIP(host) && isPrivateAddress(host)) {
    throw new RelayRefused("private relay address");
  }
  return u;
};

export type ConnState = "disconnected" | "connecting" | "open" | "authenticated" | "auth-failed";

export class RelayConnection {
  readonly url: string;
  readonly label: "anon" | "priv";
  state: ConnState = "disconnected";
  /** Gateway clock of the last message received. */
  lastMessageAt = 0;
  lastEventAt = 0;
  /** Gateway clock when the connection last became ready. */
  readyAt = 0;
  /** Incremented on every (re)connect: state bound to an older socket is ignored. */
  generation = 0;
  /** Last policy refusal, if the relay URL or its address is not allowed. */
  refused: string | null = null;
  authMessage: string | null = null;
  /** An AUTH challenge arrived on the current socket (privileged connections only). */
  challenged = false;
  #ws: WebSocket | undefined;
  #handlers: ConnectionHandlers;
  #opts: ConnectionOptions;
  #retry = 0;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;
  #authEventId: string | undefined;
  #ready = false;

  constructor(opts: ConnectionOptions, handlers: ConnectionHandlers) {
    this.url = opts.url;
    this.label = opts.label;
    this.#opts = opts;
    this.#handlers = handlers;
  }

  /** True when REQs may be sent (open, and authenticated or no challenge came). */
  get ready(): boolean {
    return this.#ready;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#ready = false;
    this.state = "disconnected";
    try {
      this.#ws?.close();
    } catch {
      // ignore
    }
    this.#ws = undefined;
  }

  send(msg: unknown[]): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.#ws.send(JSON.stringify(msg));
    return true;
  }

  req(subId: string, filters: Filter[]): boolean {
    return this.send(["REQ", subId, ...filters]);
  }

  close(subId: string): void {
    this.send(["CLOSE", subId]);
  }

  /** Drops the socket (for example after a missed liveness probe) and reconnects. */
  reconnect(): void {
    const ws = this.#ws;
    if (!ws) {
      return;
    }
    try {
      ws.terminate();
    } catch {
      // onclose follows
    }
  }

  #connect(): void {
    if (this.#stopped) {
      return;
    }
    this.state = "connecting";
    this.#ready = false;
    this.generation++;
    const allowPrivate = this.#opts.allowPrivate === true;
    let ws: WebSocket;
    try {
      checkRelayUrl(this.url, allowPrivate);
      ws = new WebSocket(this.url, {
        lookup: checkedLookup(allowPrivate) as never,
        handshakeTimeout: 10000,
        followRedirects: false,
        maxPayload: 4 * 1024 * 1024,
      });
    } catch (e) {
      if (e instanceof RelayRefused) {
        this.refused = e.message;
        this.#opts.logger.warn("relay refused by policy", { relay: this.url, reason: e.message });
      }
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.onopen = () => {
      this.#retry = 0;
      this.refused = null;
      this.state = "open";
      this.challenged = false;
      this.authMessage = null;
      this.#handlers.onOpen();
      if (this.#opts.signAuth) {
        // Wait briefly for a challenge; relays that never challenge still get REQs.
        this.#timer = setTimeout(() => this.#markReady(), this.#opts.authWaitMs ?? 2000);
      } else {
        this.#markReady();
      }
    };
    ws.onmessage = (m) => this.#onMessage(typeof m.data === "string" ? m.data : String(m.data));
    ws.onclose = () => {
      if (this.#ws !== ws) {
        return;
      }
      this.#ws = undefined;
      this.#ready = false;
      this.state = "disconnected";
      clearTimeout(this.#timer);
      this.#handlers.onDisconnect();
      this.#scheduleReconnect();
    };
    ws.onerror = (e) => {
      if (/no public address/.test(String(e.message))) {
        this.refused = "private relay address";
      }
      // onclose follows
    };
  }

  #markReady(): void {
    if (this.#ready || !this.#ws) {
      return;
    }
    this.#ready = true;
    this.readyAt = unixNow();
    this.#handlers.onReady();
  }

  #scheduleReconnect(): void {
    if (this.#stopped) {
      return;
    }
    const delay = Math.min(30000, 250 * 2 ** this.#retry) * (0.5 + Math.random() / 2);
    this.#retry = Math.min(this.#retry + 1, 10);
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  #onMessage(data: string): void {
    this.lastMessageAt = unixNow();
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(msg)) {
      return;
    }
    const [type, a, b, c] = msg as [unknown, unknown, unknown, unknown];
    switch (type) {
      case "EVENT":
        if (typeof a === "string") {
          this.lastEventAt = this.lastMessageAt;
          this.#handlers.onEvent(a, b);
        }
        break;
      case "EOSE":
        if (typeof a === "string") {
          this.#handlers.onEose(a);
        }
        break;
      case "CLOSED":
        if (typeof a === "string") {
          this.#handlers.onClosed(a, typeof b === "string" ? b : "");
        }
        break;
      case "AUTH":
        if (typeof a === "string") {
          this.#onChallenge(a);
        }
        break;
      case "OK":
        if (a === this.#authEventId) {
          this.#authEventId = undefined;
          if (b === true) {
            this.state = "authenticated";
            this.authMessage = null;
            clearTimeout(this.#timer);
            this.#ready = false;
            this.#markReady();
          } else {
            this.state = "auth-failed";
            this.authMessage = typeof c === "string" ? c : "auth failed";
            this.#handlers.onAuthFailed(this.authMessage);
          }
        }
        break;
      default:
        break;
    }
  }

  #onChallenge(challenge: string): void {
    const sign = this.#opts.signAuth;
    if (!sign) {
      // Anonymous connection: never answer AUTH.
      return;
    }
    this.challenged = true;
    this.#handlers.onChallenge?.(this.#ready);
    const ev = sign({
      kind: KIND.clientAuth,
      created_at: unixNow(),
      tags: [
        ["relay", this.url],
        ["challenge", challenge],
      ],
      content: "",
    });
    this.#authEventId = ev.id;
    this.send(["AUTH", ev]);
  }
}
