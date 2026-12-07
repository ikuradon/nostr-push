/**
 * One WebSocket connection to a relay (NIP-01), optionally authenticating with NIP-42 as
 * the gateway key. Reconnects with backoff. Uses the platform `WebSocket` (Node 22+).
 */
import { type EventTemplate, KIND, type NostrEvent, unixNow } from "@nostr-push/protocol";
import type { Logger } from "../log.ts";

export type Filter = Record<string, unknown>;

export interface ConnectionHandlers {
  onOpen(): void;
  /** REQs may be sent: open, and authenticated or no AUTH challenge arrived in time. */
  onReady(): void;
  onAuthFailed(message: string): void;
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
}

export type ConnState = "disconnected" | "connecting" | "open" | "authenticated" | "auth-failed";

export class RelayConnection {
  readonly url: string;
  readonly label: "anon" | "priv";
  state: ConnState = "disconnected";
  /** Gateway clock of the last message received. */
  lastMessageAt = 0;
  lastEventAt = 0;
  authMessage: string | null = null;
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

  #connect(): void {
    if (this.#stopped) {
      return;
    }
    this.state = "connecting";
    this.#ready = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.onopen = () => {
      this.#retry = 0;
      this.state = "open";
      this.#handlers.onOpen();
      if (this.#opts.signAuth) {
        // Wait briefly for a challenge; relays that never challenge still get REQs.
        this.#timer = setTimeout(() => this.#markReady(), this.#opts.authWaitMs ?? 2000);
      } else {
        this.#markReady();
      }
    };
    ws.onmessage = (m) => this.#onMessage(typeof m.data === "string" ? m.data : "");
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
    ws.onerror = () => {
      // onclose follows
    };
  }

  #markReady(): void {
    if (this.#ready || !this.#ws) {
      return;
    }
    this.#ready = true;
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
