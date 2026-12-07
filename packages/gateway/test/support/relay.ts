/**
 * In-process test relay: NIP-01, NIP-42 AUTH, and a privileged-reader allowlist (the
 * "read grant" of GUIDE §2.1, as in the reference strfry patch). Restricted events (DM kinds,
 * or any event carrying a test-only `["acl", <pubkey>]` tag) are served only to an
 * authenticated pubkey allowed by the policy, or to a privileged reader.
 */
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { type NostrEvent, verifyEvent } from "@nostr-push/protocol";
import { type WebSocket, WebSocketServer } from "ws";

interface Filter {
  ids?: string[];
  kinds?: number[];
  authors?: string[];
  since?: number;
  until?: number;
  limit?: number;
  [tag: string]: unknown;
}

const RESTRICTED_KINDS = [4, 1059];

export const isRestricted = (e: NostrEvent): boolean =>
  RESTRICTED_KINDS.includes(e.kind) || e.tags.some((t) => t[0] === "acl");

/** The relay's per-event policy, reproduced by the gateway's `may_read` hook in tests. */
export const relayPolicy = (who: string | "anonymous", e: NostrEvent): "allow" | "deny" => {
  if (!isRestricted(e)) {
    return "allow";
  }
  if (who === "anonymous") {
    return "deny";
  }
  if (e.pubkey === who) {
    return "allow";
  }
  const acl = e.tags.filter((t) => t[0] === "acl").map((t) => t[1]);
  if (acl.length > 0) {
    return acl.includes(who) ? "allow" : "deny";
  }
  return e.tags.some((t) => t[0] === "p" && t[1] === who) ? "allow" : "deny";
};

const matches = (f: Filter, e: NostrEvent): boolean => {
  if (f.ids && !f.ids.includes(e.id)) {
    return false;
  }
  if (f.kinds && !f.kinds.includes(e.kind)) {
    return false;
  }
  if (f.authors && !f.authors.includes(e.pubkey)) {
    return false;
  }
  if (f.since !== undefined && e.created_at < f.since) {
    return false;
  }
  if (f.until !== undefined && e.created_at > f.until) {
    return false;
  }
  for (const [k, v] of Object.entries(f)) {
    if (k.startsWith("#") && Array.isArray(v)) {
      const name = k.slice(1);
      if (!e.tags.some((t) => t[0] === name && (v as string[]).includes(t[1] as string))) {
        return false;
      }
    }
  }
  return true;
};

interface Client {
  ws: WebSocket;
  challenge: string;
  authed: string | undefined;
  subs: Map<string, Filter[]>;
}

export class TestRelay {
  readonly events: NostrEvent[] = [];
  readonly privilegedReaders = new Set<string>();
  /** Received REQ log (for assertions). */
  readonly reqs: { authed: string | undefined; subId: string; filters: Filter[] }[] = [];
  /** Stop answering anything while keeping sockets open (a half-open connection). */
  silent = false;
  /** Answer anonymous-read lookups (`lk:` REQs) on the authenticated sockets instead. */
  misrouteLookups = false;
  /** Refuse NIP-42 AUTH from everyone. */
  rejectAuth = false;
  /** Serve nothing to unauthenticated clients: every REQ gets `CLOSED auth-required:`. */
  authRequiredForAll = false;
  /** With `authRequiredForAll`: repeat the socket's challenge with every refused REQ (khatru). */
  challengePerReq = false;
  /** AUTH events received so far. */
  auths = 0;
  /** Never send an AUTH challenge and serve every event to everyone (an open relay). */
  noChallenge = false;
  /** Send challenges but never answer an AUTH event (the challenge stays outstanding). */
  ignoreAuth = false;
  /** Send the AUTH challenge only after this many ms (0: at once). */
  challengeDelayMs = 0;
  /** Send each REQ's EOSE this many ms after its stored events (0: at once). */
  eoseDelayMs = 0;
  /** REQs whose answer (stored events and EOSE) is held until `releaseHeld()`. */
  holdReqs: ((subId: string) => boolean) | undefined;
  readonly held: { subId: string; send: () => void }[] = [];
  /** Connections accepted so far. */
  connections = 0;
  /** The relay's public service URL: when set, AUTH must carry it as the `relay` tag. */
  serviceUrl: string | undefined;
  /** `Host` header and request target of every accepted upgrade request. */
  readonly hosts: string[] = [];
  readonly paths: string[] = [];
  /** Reason text of a refused AUTH's `OK`. */
  authRefusal = "auth-required: bad auth";
  #wss: WebSocketServer | undefined;
  #clients = new Set<Client>();
  port = 0;

  get url(): string {
    return `ws://127.0.0.1:${this.port}/`;
  }

  async start(port = 0): Promise<void> {
    this.#wss = new WebSocketServer({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => this.#wss?.once("listening", () => resolve()));
    this.port = (this.#wss.address() as AddressInfo).port;
    this.#wss.on("connection", (ws, req) => {
      this.hosts.push(req.headers.host ?? "");
      this.paths.push(req.url ?? "");
      this.#onConnection(ws);
    });
  }

  async stop(): Promise<void> {
    for (const c of this.#clients) {
      c.ws.terminate();
    }
    this.#clients.clear();
    await new Promise<void>((resolve) =>
      this.#wss ? this.#wss.close(() => resolve()) : resolve(),
    );
    this.#wss = undefined;
  }

  /** Number of open connections. */
  get openConnections(): number {
    return this.#clients.size;
  }

  /** Sends the held answers matching `filter` (all by default), oldest first. */
  releaseHeld(filter: (subId: string) => boolean = () => true): number {
    let n = 0;
    for (let i = 0; i < this.held.length; ) {
      const h = this.held[i] as { subId: string; send: () => void };
      if (filter(h.subId)) {
        this.held.splice(i, 1);
        h.send();
        n++;
      } else {
        i++;
      }
    }
    return n;
  }

  /** Sends `CLOSED` for every open subscription whose id starts with `prefix`. */
  closeSubs(prefix: string, message: string): number {
    let n = 0;
    for (const c of this.#clients) {
      for (const id of [...c.subs.keys()]) {
        if (id.startsWith(prefix)) {
          c.subs.delete(id);
          c.ws.send(JSON.stringify(["CLOSED", id, message]));
          n++;
        }
      }
    }
    return n;
  }

  /** Sends a fresh AUTH challenge on every open connection (an earlier AUTH still stands). */
  rechallenge(): void {
    for (const c of this.#clients) {
      c.challenge = randomBytes(16).toString("hex");
      c.ws.send(JSON.stringify(["AUTH", c.challenge]));
    }
  }

  /** Drops every connection (clients reconnect). */
  dropConnections(): void {
    for (const c of this.#clients) {
      c.ws.terminate();
    }
  }

  #mayRead(c: Client, e: NostrEvent): boolean {
    if (this.noChallenge || !isRestricted(e)) {
      return true;
    }
    if (c.authed && this.privilegedReaders.has(c.authed)) {
      return true;
    }
    return c.authed !== undefined && relayPolicy(c.authed, e) === "allow";
  }

  #onConnection(ws: WebSocket): void {
    const c: Client = {
      ws,
      challenge: randomBytes(16).toString("hex"),
      authed: undefined,
      subs: new Map(),
    };
    this.#clients.add(c);
    this.connections++;
    ws.on("close", () => this.#clients.delete(c));
    if (!this.noChallenge) {
      if (this.challengeDelayMs > 0) {
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(["AUTH", c.challenge]));
          }
        }, this.challengeDelayMs);
      } else {
        ws.send(JSON.stringify(["AUTH", c.challenge]));
      }
    }
    ws.on("message", (data) => {
      let msg: unknown[];
      try {
        msg = JSON.parse(String(data)) as unknown[];
      } catch {
        return;
      }
      const [type, ...rest] = msg;
      if (this.silent) {
        return;
      }
      if (type === "EVENT") {
        this.publish(rest[0] as NostrEvent, c);
      } else if (type === "REQ") {
        const subId = rest[0] as string;
        const filters = rest.slice(1) as Filter[];
        this.reqs.push({ authed: c.authed, subId, filters });
        if (this.authRequiredForAll && c.authed === undefined) {
          ws.send(
            JSON.stringify(["CLOSED", subId, "auth-required: this relay serves members only"]),
          );
          if (this.challengePerReq) {
            ws.send(JSON.stringify(["AUTH", c.challenge]));
          }
          return;
        }
        if (this.misrouteLookups && subId.startsWith("lk:")) {
          for (const other of this.#clients) {
            if (other !== c && other.authed !== undefined) {
              for (const e of this.events.filter((x) => filters.some((f) => matches(f, x)))) {
                other.ws.send(JSON.stringify(["EVENT", subId, e]));
              }
            }
          }
          ws.send(JSON.stringify(["EOSE", subId]));
          return;
        }
        c.subs.set(subId, filters);
        const out = this.events
          .filter((e) => filters.some((f) => matches(f, e)) && this.#mayRead(c, e))
          .sort((a, b) => b.created_at - a.created_at);
        const limit = Math.min(...filters.map((f) => f.limit ?? Number.POSITIVE_INFINITY));
        const answer = () => {
          if (ws.readyState !== ws.OPEN) {
            return;
          }
          for (const e of out.slice(0, limit)) {
            ws.send(JSON.stringify(["EVENT", subId, e]));
          }
          const eose = () => {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify(["EOSE", subId]));
            }
          };
          if (this.eoseDelayMs > 0) {
            setTimeout(eose, this.eoseDelayMs).unref();
          } else {
            eose();
          }
        };
        if (this.holdReqs?.(subId)) {
          this.held.push({ subId, send: answer });
        } else {
          answer();
        }
      } else if (type === "CLOSE") {
        c.subs.delete(rest[0] as string);
      } else if (type === "AUTH") {
        this.auths++;
        if (this.ignoreAuth) {
          return;
        }
        const e = rest[0] as NostrEvent;
        const ok =
          !this.rejectAuth &&
          verifyEvent(e) &&
          e.kind === 22242 &&
          e.tags.some((t) => t[0] === "challenge" && t[1] === c.challenge) &&
          (this.serviceUrl === undefined ||
            e.tags.some((t) => t[0] === "relay" && t[1] === this.serviceUrl));
        if (ok) {
          c.authed = e.pubkey;
        }
        ws.send(JSON.stringify(["OK", e.id, ok, ok ? "" : this.authRefusal]));
      }
    });
  }

  /** Stores an event and delivers it to matching live subscriptions. */
  publish(e: NostrEvent, from?: Client): void {
    const id = e.id;
    if (!verifyEvent(e)) {
      from?.ws.send(JSON.stringify(["OK", id, false, "invalid: bad signature"]));
      return;
    }
    this.events.push(e);
    from?.ws.send(JSON.stringify(["OK", e.id, true, ""]));
    for (const c of this.#clients) {
      for (const [subId, filters] of c.subs) {
        if (filters.some((f) => matches(f, e)) && this.#mayRead(c, e)) {
          c.ws.send(JSON.stringify(["EVENT", subId, e]));
        }
      }
    }
  }

  /** Stores an event without delivering it live (as if written while nobody listened). */
  store(e: NostrEvent): void {
    this.events.push(e);
  }
}
