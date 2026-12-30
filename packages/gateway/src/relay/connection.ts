/**
 * One WebSocket connection to a relay (NIP-01), optionally authenticating with NIP-42 as
 * the gateway key. Reconnects with backoff.
 *
 * NIP-42 handling follows rx-nostr (penpenpng/rx-nostr, MIT: its `AuthProxy` and
 * `SubscribeProxy`): REQs go out as soon as the socket opens, with no wait for a challenge;
 * an AUTH challenge is answered whenever it arrives, also on an already authenticated socket;
 * the AUTH's `OK` settles it. After a successful AUTH the owner re-sends its REQs (rx-nostr
 * re-sends those that were `CLOSED` with `auth-required:`; the watcher re-sends all
 * privileged REQs, since a relay may also filter silently). While a challenge is pending,
 * nothing the socket returned counts as authenticated (`authPending`). A challenge string
 * already answered on the socket is not answered again: relays such as khatru repeat the
 * same challenge with every REQ they refuse with `auth-required:`, and N refused REQs must
 * not cost N signatures and N re-send rounds.
 *
 * Network policy (as for push endpoints): `wss:` only, and the socket connects to an address
 * resolved and checked against the private ranges. `allowPrivate` is the operator's explicit
 * exception for a colocated relay (`ALLOW_PRIVATE_RELAYS=1`); it also permits `ws:`.
 *
 * Dial URL (`RELAY_DIAL_URLS`): the operator may name a different socket target for an
 * attached relay, e.g. the relay's address on an internal network, so that the relay sees the
 * gateway as the socket peer. `url` stays the relay's identity: the NIP-42 `relay` tag, the
 * `Host` header and the path and query of the upgrade request, logs, checkpoints, diagnostics
 * and metrics all use it; the dial URL supplies only scheme, host and port. It is trusted
 * operator configuration, so it may resolve to private addresses (unlike the URLs the policy
 * above guards); `ws:` is allowed only to internal addresses. It is never logged, and the
 * free-form text of that relay's `OK`/`CLOSED` refusals is withheld (`withheldReason`).
 */
import { isIP } from "node:net";
import { type EventTemplate, KIND, type NostrEvent, unixNow } from "@nostr-push/protocol";
import WebSocket from "ws";
import type { Logger } from "../log.ts";
import { checkedLookup, dialLookup, isInternalAddress, isPrivateAddress } from "../net.ts";

export type Filter = Record<string, unknown>;

export interface ConnectionHandlers {
  onOpen(): void;
  /** The socket is open: REQs may be sent (privileged ones may be answered unauthenticated). */
  onReady(): void;
  /** An AUTH challenge arrived and was answered (privileged connections). */
  onChallenge?(): void;
  /** The relay accepted the AUTH for the latest challenge: re-send the REQs. */
  onAuthenticated?(): void;
  onAuthFailed(message: string): void;
  onEvent(subId: string, event: unknown): void;
  onEose(subId: string): void;
  onClosed(subId: string, message: string): void;
  /** A `NOTICE` (relay text; withheld for a dialed relay). Never log it. */
  onNotice?(message: string): void;
  onDisconnect(): void;
}

export interface ConnectionOptions {
  url: string;
  /** Signs the NIP-42 AUTH event; absent for anonymous connections. */
  signAuth?: (t: EventTemplate) => NostrEvent;
  /** Absent for relays that users name: the log does not say which those are. */
  logger?: Logger;
  label: "anon" | "priv";
  /** Operator exception: allow `ws:` and private addresses (colocated relay). */
  allowPrivate?: boolean;
  /** Socket target in place of `url` (operator configuration; see `checkDialUrl`). */
  dialUrl?: string;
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

/**
 * Checks an operator dial URL (throws `RelayRefused`): `ws:` or `wss:` with host and port
 * only (no path, query, userinfo or fragment; the upgrade request keeps the canonical path
 * and query), and `ws:` not to a non-internal IP literal. A `ws:` host name is checked when it
 * resolves (`dialLookup`). Messages never include the URL.
 */
export const checkDialUrl = (url: string): URL => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new RelayRefused("invalid dial URL");
  }
  if (u.protocol !== "wss:" && u.protocol !== "ws:") {
    throw new RelayRefused("dial URL must be ws: or wss:");
  }
  if (u.username || u.password || url.includes("#")) {
    throw new RelayRefused("dial URL must not have userinfo or a fragment");
  }
  // Only the transport comes from the dial URL: the request target is the canonical one.
  if (u.pathname !== "/" || u.search !== "") {
    throw new RelayRefused("dial URL must be scheme, host and port only (no path or query)");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol === "ws:" && isIP(host) && !isInternalAddress(host)) {
    throw new RelayRefused("ws: dial URL must be a private address");
  }
  return u;
};

/** NIP-01 machine-readable prefixes of `OK` and `CLOSED` messages. */
const REASON_PREFIXES = new Set([
  "duplicate",
  "pow",
  "blocked",
  "rate-limited",
  "invalid",
  "restricted",
  "mute",
  "error",
  "auth-required",
]);

/**
 * Relay text from a dialed (internal) relay may name its internal address: keep only the
 * NIP-01 prefix and replace the free-form part with gateway text.
 */
export const withheldReason = (message: string): string => {
  const prefix = /^([a-z-]+):/.exec(message)?.[1];
  return prefix !== undefined && REASON_PREFIXES.has(prefix)
    ? `${prefix}: relay message withheld`
    : "relay message withheld";
};

/** Challenge strings remembered per socket (repeats of these are not answered again). */
const MAX_ANSWERED = 16;

export type ConnState = "disconnected" | "connecting" | "open" | "authenticated" | "auth-failed";

export class RelayConnection {
  readonly url: string;
  readonly label: "anon" | "priv";
  state: ConnState = "disconnected";
  /** Gateway clock of the last message received. */
  lastMessageAt = 0;
  lastEventAt = 0;
  /** Gateway clock when the socket last opened. */
  readyAt = 0;
  /** Incremented on every (re)connect: state bound to an older socket is ignored. */
  generation = 0;
  /** Last policy refusal, if the relay URL or its address is not allowed. */
  refused: string | null = null;
  authMessage: string | null = null;
  /** An AUTH challenge arrived on the current socket (privileged connections only). */
  challenged = false;
  /** An AUTH challenge arrived on the current socket, which is anonymous: it gets no answer. */
  unanswered = false;
  /** A challenge was answered and its `OK` has not arrived yet. */
  authPending = false;
  /** Characters the relay may still send before it is hung up on; no limit when absent. */
  allowance: number | undefined;
  /** Challenges answered on the current socket: a REQ sent before the latest is stale. */
  authEpoch = 0;
  #ws: WebSocket | undefined;
  #handlers: ConnectionHandlers;
  #opts: ConnectionOptions;
  #retry = 0;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;
  #authEventId: string | undefined;
  /** Challenge strings answered on the current socket. */
  #answered = new Set<string>();
  #ready = false;

  constructor(opts: ConnectionOptions, handlers: ConnectionHandlers) {
    this.url = opts.url;
    this.label = opts.label;
    this.#opts = opts;
    this.#handlers = handlers;
  }

  /** The last attempt to connect failed, or the socket was lost and is not back yet. */
  get failing(): boolean {
    return this.#retry > 0;
  }

  /** True when REQs may be sent (the socket is open). */
  get ready(): boolean {
    return this.#ready;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  /** `abrupt`: without waiting for the relay to say goodbye. */
  stop(abrupt = false): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#ready = false;
    this.state = "disconnected";
    this.authPending = false;
    try {
      if (abrupt) {
        this.#ws?.terminate();
      } else {
        this.#ws?.close();
      }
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
    const dialUrl = this.#opts.dialUrl;
    let ws: WebSocket;
    try {
      const common = {
        handshakeTimeout: 10000,
        followRedirects: false,
        maxPayload: 4 * 1024 * 1024,
      };
      if (dialUrl === undefined) {
        checkRelayUrl(this.url, allowPrivate);
        ws = new WebSocket(this.url, { ...common, lookup: checkedLookup(allowPrivate) as never });
      } else {
        const dial = checkDialUrl(dialUrl);
        // Transport (scheme, host, port) from the dial URL; request target from the canonical.
        const canonical = new URL(this.url);
        const target = new URL(
          `${dial.protocol}//${dial.host}${canonical.pathname}${canonical.search}`,
        );
        ws = new WebSocket(target, {
          ...common,
          lookup: dialLookup(target.protocol === "ws:") as never,
          // The relay's own name, as it would see it from a public client.
          headers: { Host: new URL(this.url).host },
        });
      }
    } catch (e) {
      if (e instanceof RelayRefused) {
        this.refused = e.message;
        this.#opts.logger?.warn("relay refused by policy", { relay: this.url, reason: e.message });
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
      this.unanswered = false;
      this.authPending = false;
      this.authEpoch = 0;
      this.authMessage = null;
      this.#authEventId = undefined;
      this.#answered.clear();
      this.#handlers.onOpen();
      // As in rx-nostr, REQs are not held back waiting for a challenge.
      this.#ready = true;
      this.readyAt = unixNow();
      this.#handlers.onReady();
    };
    ws.onmessage = (m) => {
      const data = typeof m.data === "string" ? m.data : String(m.data);
      if (this.allowance !== undefined) {
        this.allowance -= data.length;
        if (this.allowance < 0) {
          ws.terminate();
          return;
        }
      }
      this.#onMessage(data);
    };
    ws.onclose = () => {
      if (this.#ws !== ws) {
        return;
      }
      this.#ws = undefined;
      this.#ready = false;
      this.state = "disconnected";
      this.authPending = false;
      clearTimeout(this.#timer);
      this.#handlers.onDisconnect();
      this.#scheduleReconnect();
    };
    ws.onerror = (e) => {
      const m = String(e.message);
      if (/no public address/.test(m)) {
        this.refused = "private relay address";
      } else if (/no private address/.test(m)) {
        this.refused = "ws: dial URL must resolve to a private address";
      }
      // onclose follows
    };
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
          this.#handlers.onClosed(a, this.#relayText(typeof b === "string" ? b : ""));
        }
        break;
      case "NOTICE":
        if (typeof a === "string") {
          this.#handlers.onNotice?.(this.#relayText(a));
        }
        break;
      case "AUTH":
        if (typeof a === "string") {
          this.#onChallenge(a);
        }
        break;
      case "OK":
        // Only the OK for the AUTH answering the latest challenge settles it.
        if (this.#authEventId !== undefined && a === this.#authEventId) {
          this.#authEventId = undefined;
          this.authPending = false;
          if (b === true) {
            this.state = "authenticated";
            this.authMessage = null;
            this.#handlers.onAuthenticated?.();
          } else {
            this.state = "auth-failed";
            this.authMessage = typeof c === "string" ? this.#relayText(c) : "auth failed";
            this.#handlers.onAuthFailed(this.authMessage);
          }
        }
        break;
      default:
        break;
    }
  }

  /** Relay-supplied text, withheld for a dialed relay (it may name the internal endpoint). */
  #relayText(message: string): string {
    return this.#opts.dialUrl === undefined || message === "" ? message : withheldReason(message);
  }

  #onChallenge(challenge: string): void {
    const sign = this.#opts.signAuth;
    if (!sign) {
      // Anonymous connection: never answer AUTH.
      this.unanswered = true;
      return;
    }
    if (this.#answered.has(challenge)) {
      // A repeat of a challenge already answered (pending, accepted or refused): its OK
      // settles it, and an accepted AUTH still stands.
      return;
    }
    if (this.#answered.size >= MAX_ANSWERED) {
      // Bounded: a relay that keeps changing its challenge gets the oldest ones answered again.
      this.#answered.delete(this.#answered.values().next().value as string);
    }
    this.#answered.add(challenge);
    this.challenged = true;
    this.authPending = true;
    this.authEpoch++;
    this.#handlers.onChallenge?.();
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
