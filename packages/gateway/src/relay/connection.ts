/**
 * One WebSocket connection to a relay (NIP-01), optionally signed in with NIP-42: as the gateway
 * at a relay it belongs to, or as the user of a personal gateway. Reconnects with backoff.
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
 * The answer may take its time (`sign-in.ts`), since a user's signer may wait for them. It belongs to the
 * socket and the challenge it was asked for: where either is another by then, it is thrown away. With
 * a user's signer the sign-in is sparing: see `SignIn.sparing` and the state table in
 * `docs/spec-notes.md`.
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
 *
 * At an outside relay the gateway is a guest (`Guest`, GUIDE §1.14): when it connects again is up to
 * `Patience`, how many connections one host gets to `Doors`, and how much is read to `Inflow`.
 */
import { isIP } from "node:net";
import { unixNow } from "@nostr-push/protocol";
import WebSocket from "ws";
import type { Logger } from "../log.ts";
import {
  AddressTaken,
  checkedLookup,
  dialLookup,
  isInternalAddress,
  isPrivateAddress,
  retryAfterSeconds,
} from "../net.ts";
import { Crowded, type Doors, type Entry } from "./doors.ts";
import type { Inflow } from "./inflow.ts";
import { FLOOD, isRefusal, type Patience } from "./patience.ts";
import type { SignIn } from "./sign-in.ts";
import type { GroupState } from "./watcher.ts";

export type Filter = Record<string, unknown>;

export interface ConnectionHandlers {
  onOpen(): void;
  /** The socket is open: REQs may be sent (privileged ones may be answered unauthenticated). */
  onReady(): void;
  /** An AUTH challenge arrived, and is answered as soon as it is signed (privileged connections). */
  onChallenge?(): void;
  /** The relay accepted the AUTH for the latest challenge: re-send the REQs. */
  onAuthenticated?(): void;
  onAuthFailed(message: string): void;
  /** True: it answers an open question and its signature holds (`Inflow` lets more of these in). */
  onEvent(subId: string, event: unknown): unknown;
  onEose(subId: string): void;
  /** After its `EOSE`: the relay has more for those who sign in (NIP-67). */
  onMore?(subId: string): void;
  onClosed(subId: string, message: string): void;
  onPong?(): void;
  /** A `NOTICE` (relay text; withheld for a dialed relay). Never log it. */
  onNotice?(message: string): void;
  onDisconnect(): void;
}

/** What holds at a relay that does not know the gateway. */
export interface Guest {
  patience: Patience;
  inflow: Inflow;
  /** A longer event is not looked at. */
  maxEventBytes: number;
  /** A relay that brings too much for so long is left. */
  floodMs: number;
  /** An event that nobody looks at: too long, or for a question we closed while it was answered. */
  onDropped: (reason: "too_long" | "late") => void;
  /** It does not want us, or we had to leave it. */
  onRefused: (state: GroupState, retryAfter?: number) => void;
}

export interface ConnectionOptions {
  url: string;
  /** Answers NIP-42 challenges; absent for anonymous connections. */
  signIn?: SignIn;
  /** Absent for relays that users name: the log does not say which those are. */
  logger?: Logger;
  label: "anon" | "priv";
  /** Operator exception: allow `ws:` and private addresses (colocated relay). */
  allowPrivate?: boolean;
  /** Socket target in place of `url` (operator configuration; see `checkDialUrl`). */
  dialUrl?: string;
  userAgent?: string | undefined;
  guest?: Guest;
  /** Bounds the connections to one host. */
  doors?: Doors | undefined;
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
const MAX_HEARD = 16;
/** Questions remembered whose answer has not ended. */
const MAX_UNFINISHED = 1000;
/** How often a guest looks whether its wait is over (ms). */
const LOOK_MS = 250;
const RELAY_MESSAGES = new Set<unknown>(["EVENT", "EOSE", "CLOSED", "NOTICE", "AUTH", "OK"]);
/** What stands around an event in a message, at most. */
const FRAME_BYTES = 200;
/** So long a relay is left alone that shows nothing without a sign-in, while there can be none (seconds). */
const TURNED_AWAY = 3600;
/** Close codes of a relay that does not want us: policy violation, try again later. */
const REFUSING_CODES = [1008, 1013];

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
  /** A challenge is being signed, or was answered and its `OK` has not arrived yet. */
  authPending = false;
  /** Characters the relay may still send before it is hung up on; no limit when absent. */
  allowance: number | undefined;
  /** Until when a relay that brought too much is not read (`performance.now()`). */
  pausedUntil = Number.NEGATIVE_INFINITY;
  /** Challenges answered on the current socket: a REQ sent before the latest is stale. */
  authEpoch = 0;
  #ws: WebSocket | undefined;
  #handlers: ConnectionHandlers;
  #opts: ConnectionOptions;
  #retry = 0;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;
  #authEventId: string | undefined;
  /** Challenge strings heard on the current socket. */
  #heard = new Set<string>();
  /** The newest challenge while it has no answer: only this one is still good (NIP-42). */
  #open: string | undefined;
  /** The question to the signer that has no answer yet. */
  #asking: AbortController | undefined;
  /** Signed in, and the relay wants another sign-in all the same: its next challenge is answered. */
  #wanted = false;
  /** The relay has answered a question on a connection that was not signed in. */
  #answersAnybody = false;
  /** When a connection ended on which the relay wanted a sign-in and showed nothing without it. */
  #turnedAwayAt: number | undefined;
  /**
   * At an outside relay: questions whose answer has not ended, and whether we closed them. The rest of
   * such an answer is on its way already, and is no flood.
   */
  readonly #unfinished = new Map<string, boolean>();
  #ready = false;

  constructor(opts: ConnectionOptions, handlers: ConnectionHandlers) {
    this.url = opts.url;
    this.label = opts.label;
    this.#opts = opts;
    this.#handlers = handlers;
  }

  /** The last attempt to connect failed, or the socket was lost and is not back yet. */
  get failing(): boolean {
    return this.#opts.guest ? this.#opts.guest.patience.waits || this.signerWaits : this.#retry > 0;
  }

  /**
   * The relay shows nothing without a sign-in, and the person's signer is not to be asked now: there is
   * nothing to connect for. Not so where it answers anybody, or has never asked for a sign-in: what rings
   * there needs no signer. The hour is for the case that we have judged by a connection that was cut off.
   */
  get signerWaits(): boolean {
    const { signIn, guest } = this.#opts;
    return (
      signIn?.sparing === true &&
      guest !== undefined &&
      this.#turnedAwayAt !== undefined &&
      guest.patience.now() - this.#turnedAwayAt < TURNED_AWAY &&
      !signIn.may(false)
    );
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
    this.#forgetSignIn();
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
    if (this.#opts.guest) {
      this.#unfinished.set(subId, false);
      if (this.#unfinished.size > MAX_UNFINISHED) {
        this.#unfinished.delete(this.#unfinished.keys().next().value as string);
      }
    }
    return this.send(["REQ", subId, ...filters]);
  }

  close(subId: string): void {
    if (this.#unfinished.has(subId)) {
      this.#unfinished.set(subId, true);
    }
    this.send(["CLOSE", subId]);
  }

  /** Asks the other end for a sign of life (`onPong`), without a question to the relay. */
  ping(): void {
    this.#ws?.ping();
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

  /** Says goodbye. A guest comes back when its patience allows it. */
  hangUp(): void {
    this.#ws?.close();
  }

  #connect(): void {
    if (this.#stopped) {
      return;
    }
    if (this.failing && this.#opts.guest) {
      this.#timer = setTimeout(() => this.#connect(), LOOK_MS);
      return;
    }
    this.state = "connecting";
    this.challenged = false;
    this.#ready = false;
    this.generation++;
    const allowPrivate = this.#opts.allowPrivate === true;
    const { dialUrl, userAgent, guest, doors } = this.#opts;
    const agent = userAgent === undefined ? {} : { "User-Agent": userAgent };
    let ws: WebSocket;
    let entry: Entry | undefined;
    try {
      const common = {
        handshakeTimeout: 10000,
        followRedirects: false,
        maxPayload: 4 * 1024 * 1024,
      };
      if (dialUrl === undefined) {
        const { hostname } = checkRelayUrl(this.url, allowPrivate);
        entry = doors?.enter(hostname);
        ws = new WebSocket(this.url, {
          ...common,
          // Up to 2 MB are read in one turn, and to check the thousands of posts in them takes
          // seconds. So everybody else gets a turn after each message.
          ...(guest ? { allowSynchronousEvents: false } : {}),
          headers: agent,
          lookup: (entry?.lookup(allowPrivate) ?? checkedLookup(allowPrivate)) as never,
        });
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
          headers: { ...agent, Host: new URL(this.url).host },
        });
      }
    } catch (e) {
      entry?.leave();
      this.state = "disconnected";
      if (e instanceof Crowded) {
        guest?.patience.crowded();
      } else if (e instanceof RelayRefused) {
        this.refused = e.message;
        this.#opts.logger?.warn("relay refused by policy", { relay: this.url, reason: e.message });
      }
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    if (guest) {
      ws.on("unexpected-response", (_req, res) => {
        const retryAfter = retryAfterSeconds(res.headers["retry-after"]);
        if (res.statusCode === 403 || res.statusCode === 429 || retryAfter !== undefined) {
          const message = `the relay refused the connection (HTTP ${res.statusCode})`;
          guest.onRefused({ state: "rejected", message }, retryAfter);
        }
        ws.terminate();
      });
      ws.on("pong", () => this.#handlers.onPong?.());
    }
    ws.onopen = () => {
      guest?.patience.opened();
      this.#retry = 0;
      this.refused = null;
      this.state = "open";
      this.challenged = false;
      this.unanswered = false;
      this.#forgetSignIn();
      this.authEpoch = 0;
      this.authMessage = null;
      this.#heard.clear();
      this.#unfinished.clear();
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
      if (guest) {
        this.#hear(ws, data, guest);
      } else {
        this.#onMessage(data);
      }
    };
    ws.onclose = ({ code, reason }) => {
      entry?.leave();
      if (this.#ws !== ws) {
        return;
      }
      if (REFUSING_CODES.includes(code)) {
        const message = reason || `the relay closed the connection (${code})`;
        guest?.onRefused({ state: "rejected", message });
      }
      const signedIn = this.state === "authenticated";
      const turnedAway = this.challenged && !signedIn && !this.#answersAnybody;
      this.#turnedAwayAt = turnedAway ? guest?.patience.now() : undefined;
      this.#ws = undefined;
      this.#ready = false;
      this.state = "disconnected";
      this.#forgetSignIn();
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
      } else if (e.error instanceof AddressTaken) {
        guest?.patience.crowded();
      }
      // onclose follows
    };
  }

  #scheduleReconnect(): void {
    if (this.#stopped) {
      return;
    }
    if (this.#opts.guest) {
      this.#opts.guest.patience.missed();
      this.#connect();
      return;
    }
    const delay = Math.min(30000, 250 * 2 ** this.#retry) * (0.5 + Math.random() / 2);
    this.#retry = Math.min(this.#retry + 1, 10);
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  /** A message at an outside relay, and what it costs. */
  #hear(ws: WebSocket, data: string, guest: Guest): void {
    if (ws.readyState !== WebSocket.OPEN) {
      // What was read before we hung up.
      return;
    }
    const bytes = Buffer.byteLength(data);
    let asked = false;
    if (bytes <= guest.maxEventBytes + FRAME_BYTES) {
      asked = this.#onMessage(data);
    } else {
      guest.onDropped("too_long");
    }
    const now = performance.now();
    const pause = guest.inflow.add(asked, bytes, now);
    if (guest.inflow.over(now) >= guest.floodMs) {
      guest.onRefused({ state: "not-covered", message: FLOOD });
      ws.terminate();
    } else if (pause > 0 && !ws.isPaused) {
      this.pausedUntil = now + pause;
      ws.pause();
      setTimeout(() => ws.resume(), pause).unref();
    }
  }

  /** True for an event of an answer (`ConnectionHandlers.onEvent`). */
  #onMessage(data: string): boolean {
    this.lastMessageAt = unixNow();
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return false;
    }
    if (!Array.isArray(msg)) {
      return false;
    }
    const [type, a, b, c] = msg as [unknown, unknown, unknown, unknown];
    const patience = this.#opts.guest?.patience;
    if (patience && RELAY_MESSAGES.has(type)) {
      patience.known = true;
    }
    switch (type) {
      case "EVENT":
        if (typeof a === "string") {
          this.lastEventAt = this.lastMessageAt;
          if (this.#unfinished.get(a) === true) {
            this.#opts.guest?.onDropped("late");
            return true;
          }
          return this.#handlers.onEvent(a, b) === true;
        }
        break;
      case "EOSE":
        if (typeof a === "string") {
          patience?.answered();
          this.#answersAnybody ||= this.state !== "authenticated";
          this.#unfinished.delete(a);
          this.#handlers.onEose(a);
          if (Array.isArray(b) && b.includes("auth")) {
            // NIP-67: there is more for those who sign in.
            this.#handlers.onMore?.(a);
            this.#refusedToUs();
          }
        }
        break;
      case "CLOSED":
        if (typeof a === "string") {
          const reason = typeof b === "string" ? b : "";
          this.#unfinished.delete(a);
          if (!isRefusal(reason) || this.wantsSignIn(reason)) {
            patience?.answered();
          }
          this.#handlers.onClosed(a, this.#relayText(reason));
          if (reason.startsWith("auth-required:")) {
            this.#refusedToUs();
          }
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
          this.#opts.signIn?.settled(b === true);
          if (b === true) {
            this.#open = undefined;
            this.authPending = false;
            this.state = "authenticated";
            this.authMessage = null;
            this.#handlers.onAuthenticated?.();
          } else {
            this.#signInFailed(typeof c === "string" ? this.#relayText(c) : "auth failed");
          }
        }
        break;
      default:
        break;
    }
    return false;
  }

  /** Relay-supplied text, withheld for a dialed relay (it may name the internal endpoint). */
  #relayText(message: string): string {
    return this.#opts.dialUrl === undefined || message === "" ? message : withheldReason(message);
  }

  #onChallenge(challenge: string): void {
    const { signIn } = this.#opts;
    if (!signIn) {
      // Anonymous connection: never answer AUTH.
      this.unanswered = true;
      return;
    }
    if (this.#heard.has(challenge)) {
      // A repeat of a challenge already heard (pending, accepted or refused): its OK
      // settles it, and an accepted AUTH still stands.
      return;
    }
    // The first one comes because we have connected. If that made a wait for the signer shorter, a relay
    // that hangs up on whoever does not sign in would end every wait after five minutes.
    const fresh = this.#heard.size > 0;
    if (this.#heard.size >= MAX_HEARD) {
      // Bounded: a relay that keeps changing its challenge gets the oldest ones answered again.
      this.#heard.delete(this.#heard.values().next().value as string);
    }
    this.#heard.add(challenge);
    this.challenged = true;
    this.#open = challenge;
    if (!signIn.sparing || this.state !== "authenticated" || this.authPending || this.#wanted) {
      this.#signIn(signIn, fresh);
    }
  }

  /** A sign-in that held until now is not enough any more: with the challenge that came since, or comes. */
  #refusedToUs(): void {
    const { signIn } = this.#opts;
    if (signIn?.sparing && this.state === "authenticated" && !this.authPending) {
      this.#wanted = true;
      this.#signIn(signIn, true);
    }
  }

  /**
   * Whether a relay says "restricted" to a person who is not signed in there yet, as some do in place of
   * `auth-required:`. It is no refusal then: their sign-in is on its way, or fails and says so.
   */
  wantsSignIn(message: string): boolean {
    return (
      this.#opts.signIn?.sparing === true &&
      this.challenged &&
      this.state !== "authenticated" &&
      /\brestricted\b/i.test(message)
    );
  }

  /** Asks a person's signer once more about a challenge it left without an answer, when it is time. */
  retrySignIn(): void {
    const { signIn } = this.#opts;
    const failed = this.state === "auth-failed" && !this.authPending;
    if (signIn?.sparing && this.#ready && failed && signIn.may(false)) {
      this.#signIn(signIn, false);
    }
  }

  /** Asks the signer about the open challenge, if it may be asked now. */
  #signIn(signIn: SignIn, fresh: boolean): void {
    const challenge = this.#open;
    if (challenge === undefined) {
      return;
    }
    // Whatever was asked before was for a challenge that is not good any more.
    this.#forgetSignIn();
    this.#open = challenge;
    this.authPending = true;
    this.authEpoch++;
    this.#handlers.onChallenge?.();
    if (!signIn.may(fresh)) {
      this.#signInFailed(signIn.message);
      return;
    }
    const asking = new AbortController();
    this.#asking = asking;
    signIn.answer(this.url, challenge, asking.signal).then(
      (event) => {
        if (this.#asking === asking) {
          this.#asking = undefined;
          this.#authEventId = event.id;
          this.send(["AUTH", event]);
        }
      },
      (e: unknown) => {
        if (this.#asking === asking) {
          this.#asking = undefined;
          this.#signInFailed(e instanceof Error ? e.message : "auth failed");
        }
      },
    );
  }

  #signInFailed(message: string): void {
    this.authPending = false;
    this.state = "auth-failed";
    this.authMessage = message;
    this.#handlers.onAuthFailed(message);
  }

  /** What belonged to the socket, or to an older challenge: an answer to it is thrown away. */
  #forgetSignIn(): void {
    this.#asking?.abort();
    this.#asking = undefined;
    this.#open = undefined;
    this.#authEventId = undefined;
    this.#wanted = false;
    this.authPending = false;
  }
}
