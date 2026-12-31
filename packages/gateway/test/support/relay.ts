/**
 * In-process test relay: NIP-01, NIP-42 AUTH, and a privileged-reader allowlist (the
 * "read grant" of GUIDE §2.1, as in the reference strfry patch). Restricted events (DM kinds,
 * or any event carrying a test-only `["acl", <pubkey>]` tag) are served only to an
 * authenticated pubkey allowed by the policy, or to a privileged reader.
 *
 * Also: a NIP-11 document over HTTP on the same port, an optional per-socket subscription
 * limit (refused with `CLOSED`, or with a `NOTICE` as strfry does), per-filter result caps
 * (`default_limit` / `max_limit`), and the peak number of open subscriptions per socket.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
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
  /** Say with each `EOSE` that there is more after a sign-in (NIP-67). */
  hintsAtMore = false;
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
  readonly authEvents: NostrEvent[] = [];
  /** Never send an AUTH challenge and serve every event to everyone (an open relay). */
  noChallenge = false;
  /** Challenge everyone, and serve every event to everyone all the same. */
  servesAnyway = false;
  /** Send challenges but never answer an AUTH event (the challenge stays outstanding). */
  ignoreAuth = false;
  /** Send the AUTH challenge only after this many ms (0: at once). */
  challengeDelayMs = 0;
  /** Send each REQ's EOSE this many ms after its stored events (0: at once). */
  eoseDelayMs = 0;
  /** REQs whose answer (stored events and EOSE) is held until `releaseHeld()`. */
  holdReqs: ((subId: string) => boolean) | undefined;
  readonly held: { subId: string; send: () => void }[] = [];
  /** The `CLOSED` text for a REQ this relay does not take, if it is one. */
  refuseReq:
    | ((subId: string, filters: Filter[], authed: string | undefined) => string | undefined)
    | undefined;
  /** Connections accepted so far. */
  connections = 0;
  /** The relay's public service URL: when set, AUTH must carry it as the `relay` tag. */
  serviceUrl: string | undefined;
  /** `Host` header and request target of every accepted upgrade request. */
  readonly hosts: string[] = [];
  readonly paths: string[] = [];
  /** Reason text of a refused AUTH's `OK`. */
  authRefusal = "auth-required: bad auth";
  /** NIP-11 document served over HTTP (`Accept: application/nostr+json`). */
  nip11: Record<string, unknown> = { name: "test relay" };
  /** Answer NIP-11 requests only after this many ms (-1: never). */
  nip11DelayMs = 0;
  /** NIP-11 requests received: `Host` header, request target and `User-Agent`. */
  readonly nip11Requests: { host: string; path: string; agent: string | undefined }[] = [];
  /** Answer upgrade requests with this HTTP status, and `Retry-After` if set. */
  refuse: { status: number; retryAfter?: string } | undefined;
  /** Close each connection at once with this code. */
  closeWith: number | undefined;
  /** `User-Agent` of every upgrade request, refused ones included. */
  readonly agents: (string | undefined)[] = [];
  /** Open subscriptions allowed per socket (probes and lookups count); undefined: no limit. */
  maxSubs: number | undefined;
  /** How a REQ over `maxSubs` is refused: `CLOSED` with the text, or a `NOTICE` (strfry). */
  subLimitMode: "closed" | "notice" = "closed";
  subLimitMessage = "too many concurrent REQs";
  /** REQs refused for `maxSubs`. */
  refusedReqs = 0;
  /** Results per filter without `limit`, and the cap on any filter's `limit`. */
  defaultLimit: number | undefined;
  maxLimit: number | undefined;
  /** Results per REQ in all (some relays cap a REQ, not each filter); undefined: none. */
  reqLimit: number | undefined;
  /** Answer a filter with `until` as if it had none. */
  ignoreUntil = false;
  /** Most subscriptions open at once on any one socket, and of those anonymous lookups. */
  peakSubs = 0;
  peakLookups = 0;
  #http: Server | undefined;
  #wss: WebSocketServer | undefined;
  #clients = new Set<Client>();
  port = 0;

  get url(): string {
    return `ws://127.0.0.1:${this.port}/`;
  }

  async start(port = 0): Promise<void> {
    const server = createServer((req, res) => {
      const { host = "", "user-agent": agent } = req.headers;
      this.nip11Requests.push({ host, path: req.url ?? "", agent });
      const answer = () => {
        if (req.headers.accept !== "application/nostr+json") {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/nostr+json");
        // As NIP-11 asks: a browser app may read it.
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.end(JSON.stringify(this.nip11));
      };
      if (this.nip11DelayMs < 0) {
        return;
      }
      if (this.nip11DelayMs > 0) {
        setTimeout(answer, this.nip11DelayMs).unref();
      } else {
        answer();
      }
    });
    this.#http = server;
    this.#wss = new WebSocketServer({
      server,
      verifyClient: ({ req }, done) => {
        this.agents.push(req.headers["user-agent"]);
        const { status, retryAfter } = this.refuse ?? {};
        done(
          status === undefined,
          status,
          "",
          retryAfter === undefined ? {} : { "Retry-After": retryAfter },
        );
      },
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
    this.port = (server.address() as AddressInfo).port;
    this.#wss.on("connection", (ws, req) => {
      if (this.closeWith !== undefined) {
        ws.close(this.closeWith, "not you");
        return;
      }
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
    const server = this.#http;
    this.#http = undefined;
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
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
    return this.closeSubsWhere((id) => id.startsWith(prefix), message);
  }

  /** Sends `CLOSED` for every open subscription matching `pred`. */
  closeSubsWhere(
    pred: (subId: string, filters: Filter[], authed: string | undefined) => boolean,
    message: string,
  ): number {
    let n = 0;
    for (const c of this.#clients) {
      for (const [id, filters] of [...c.subs]) {
        if (pred(id, filters, c.authed)) {
          c.subs.delete(id);
          c.ws.send(JSON.stringify(["CLOSED", id, message]));
          n++;
        }
      }
    }
    return n;
  }

  /** Open subscriptions per socket. */
  openSubs(): { authed: string | undefined; subs: { subId: string; filters: Filter[] }[] }[] {
    return [...this.#clients].map((c) => ({
      authed: c.authed,
      subs: [...c.subs].map(([subId, filters]) => ({ subId, filters })),
    }));
  }

  /** Sends a `NOTICE` to everybody. */
  notice(text: string): void {
    for (const c of this.#clients) {
      c.ws.send(JSON.stringify(["NOTICE", text]));
    }
  }

  /** The challenge of each open connection. */
  get challenges(): string[] {
    return [...this.#clients].map((c) => c.challenge);
  }

  /** Sends a fresh AUTH challenge on every open connection (an earlier AUTH still stands). */
  rechallenge(challenge?: string): void {
    for (const c of this.#clients) {
      c.challenge = challenge ?? randomBytes(16).toString("hex");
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
    if (this.noChallenge || this.servesAnyway || !isRestricted(e)) {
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
        const no = this.refuseReq?.(subId, filters, c.authed);
        if (no !== undefined) {
          ws.send(JSON.stringify(["CLOSED", subId, no]));
          return;
        }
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
        if (this.maxSubs !== undefined && !c.subs.has(subId) && c.subs.size >= this.maxSubs) {
          this.refusedReqs++;
          ws.send(
            JSON.stringify(
              this.subLimitMode === "closed"
                ? ["CLOSED", subId, `error: ${this.subLimitMessage}`]
                : ["NOTICE", this.subLimitMessage],
            ),
          );
          return;
        }
        c.subs.set(subId, filters);
        this.peakSubs = Math.max(this.peakSubs, c.subs.size);
        this.peakLookups = Math.max(
          this.peakLookups,
          [...c.subs.keys()].filter((id) => id.startsWith("lk:")).length,
        );
        // Per filter, newest first, up to its limit (NIP-01), capped by the relay.
        const seen = new Set<string>();
        const out: NostrEvent[] = [];
        const asked = (f: Filter): Filter =>
          this.ignoreUntil ? { ...f, until: Number.MAX_SAFE_INTEGER } : f;
        for (const f of filters) {
          const cap = Math.min(
            f.limit ?? this.defaultLimit ?? Number.POSITIVE_INFINITY,
            this.maxLimit ?? Number.POSITIVE_INFINITY,
          );
          const hits = this.events
            .filter((e) => matches(asked(f), e) && this.#mayRead(c, e))
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, cap);
          for (const e of hits) {
            if (!seen.has(e.id)) {
              seen.add(e.id);
              out.push(e);
            }
          }
        }
        out.sort((a, b) => b.created_at - a.created_at);
        if (this.reqLimit !== undefined) {
          out.splice(this.reqLimit);
        }
        const answer = () => {
          if (ws.readyState !== ws.OPEN) {
            return;
          }
          for (const e of out) {
            ws.send(JSON.stringify(["EVENT", subId, e]));
          }
          const eose = () => {
            if (ws.readyState === ws.OPEN) {
              const more = this.hintsAtMore && c.authed === undefined;
              ws.send(JSON.stringify(["EOSE", subId, ...(more ? [["auth"]] : [])]));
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
        this.authEvents.push(rest[0] as NostrEvent);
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

  /** Sends an event as it is to every open subscription but probes: a relay that lies. */
  force(e: NostrEvent, to: (subId: string) => boolean = () => true): void {
    for (const c of this.#clients) {
      for (const subId of c.subs.keys()) {
        if (!subId.startsWith("probe:") && to(subId)) {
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
