/**
 * HTTP front: routing, CORS (every route answers an unauthenticated OPTIONS), body limit
 * (`413 too_large`), JSON errors, per-IP rate limit.
 */
import http from "node:http";
import { CORS_ALLOW_HEADERS, CORS_HEADERS } from "@nostr-push/protocol";
import type { Logger } from "../log.ts";
import { ApiError, tooLarge } from "./errors.ts";

export interface Request {
  method: string;
  /** Path relative to the server root, without query. */
  path: string;
  /** Full public URL including query (for NIP-98 `u`). */
  url: string;
  headers: http.IncomingHttpHeaders;
  /** Body decoded as strict UTF-8 (invalid UTF-8 is refused with 400). */
  body: string | undefined;
  /** The exact body bytes (NIP-98 `payload` is their hash). */
  rawBody: Uint8Array | undefined;
  params: Record<string, string>;
  ip: string;
}

export interface Response {
  status: number;
  body?: unknown;
  text?: string;
  contentType?: string;
  headers?: Record<string, string>;
  /** Called once the answer has gone, or whoever asked has. */
  onSent?: () => void;
}

export type Handler = (req: Request) => Promise<Response> | Response;

/** What is known of a request before its body is read. */
export type Head = Omit<Request, "body" | "rawBody">;

/**
 * Runs before the body is read, in place of the limit per client: throws to refuse the request.
 * `countClient` counts it toward that limit after all, and throws `429` when it is over.
 */
export interface Admission {
  admit: (head: Head, countClient: () => void) => void;
  /** At most the server's. */
  maxBodyBytes: number;
}

/** The size a request declares for its body. */
export const declaredBytes = (headers: http.IncomingHttpHeaders): number =>
  Number(headers["content-length"] ?? 0);

interface Route {
  /** The path as registered (`/v1/subscriptions/:id`): the metrics label. */
  path: string;
  pattern: RegExp;
  keys: string[];
  methods: Map<string, Handler>;
  admission: Admission | undefined;
  /** For the gateway's own page alone: no CORS headers, so no other site can read the answers. */
  own: boolean;
}

export class Router {
  readonly #routes: Route[] = [];

  /** `admission` and `own` hold for every method of the path. */
  add(method: string, path: string, handler: Handler, admission?: Admission, own = false): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_m, k: string) => {
        keys.push(k);
        return "([^/]+)";
      })}$`,
    );
    let route = this.#routes.find((r) => r.pattern.source === pattern.source);
    if (!route) {
      route = { path, pattern, keys, methods: new Map(), admission, own };
      this.#routes.push(route);
    }
    route.methods.set(method, handler);
    return this;
  }

  match(path: string): { route: Route; params: Record<string, string> } | undefined {
    for (const route of this.#routes) {
      const m = route.pattern.exec(path);
      if (m) {
        const params: Record<string, string> = {};
        for (const [i, k] of route.keys.entries()) {
          try {
            params[k] = decodeURIComponent(m[i + 1] as string);
          } catch {
            throw new ApiError(400, "bad_request", "malformed path");
          }
        }
        return { route, params };
      }
    }
    return undefined;
  }
}

export interface ServerOptions {
  router: Router;
  /** Public origin used to rebuild the full request URL. */
  origin: string;
  maxBodyBytes: number;
  logger: Logger;
  /** Requests per minute per client (IPv4 address or IPv6 /64). */
  rateLimitPerMinute?: number;
  /** Behind a proxy: take the client address from the last `X-Forwarded-For` hop, or this header. */
  trustProxy?: boolean | string;
  /**
   * Called once per answered request with the registered route (`unmatched` for none), the
   * method (`other` for an unusual one) and the status. Never the raw path: ids stay out.
   */
  onResponse?: (route: string, method: string, status: number) => void;
}

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const MAX_BUCKETS = 10000;

/**
 * Whether the bearer of a key may go on: `perMinute` times a minute on average, `burst` times at
 * once.
 */
export const rateLimiter = (perMinute: number, burst = perMinute): ((key: string) => boolean) => {
  // Insertion order doubles as LRU order: a touched bucket moves to the end.
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key) => {
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60000) * perMinute);
    b.at = now;
    buckets.delete(key);
    buckets.set(key, b);
    while (buckets.size > MAX_BUCKETS) {
      const oldest = buckets.keys().next().value as string;
      buckets.delete(oldest);
    }
    if (b.tokens < 1) {
      return false;
    }
    b.tokens -= 1;
    return true;
  };
};

/** Expands an IPv6 address to 8 hextets. */
const expand6 = (ip: string): string[] | undefined => {
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  if (ip.includes("::")) {
    return [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  }
  return h.length === 8 ? h : undefined;
};

/** Rate-limit key: IPv4 (also IPv4-mapped) as is, IPv6 by its /64. */
export const clientKey = (ip: string): string => {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) {
    return v4[1] as string;
  }
  const parts = ip.includes(":") ? expand6(ip.split("%")[0] as string) : undefined;
  return parts
    ? `${parts
        .slice(0, 4)
        .map((p) => p.toLowerCase().replace(/^0+(?=.)/, ""))
        .join(":")}::/64`
    : ip;
};

const send = (res: http.ServerResponse, r: Response, own: boolean): void => {
  const headers: Record<string, string> = { ...(own ? {} : CORS_HEADERS), ...r.headers };
  let payload: string | undefined;
  if (r.text !== undefined) {
    payload = r.text;
    headers["Content-Type"] = r.contentType ?? "text/plain; charset=utf-8";
  } else if (r.body !== undefined) {
    payload = JSON.stringify(r.body);
    headers["Content-Type"] = "application/json";
  }
  if (r.onSent) {
    res.once("close", r.onSent);
  }
  res.writeHead(r.status, headers);
  res.end(payload);
};

export const errorResponse = (e: ApiError): Response => ({
  status: e.status,
  body: { error: e.code, message: e.message, ...e.extra },
  ...(e.retryAfter !== undefined ? { headers: { "Retry-After": String(e.retryAfter) } } : {}),
});

export const createServer = (opts: ServerOptions): http.Server => {
  const allow = rateLimiter(opts.rateLimitPerMinute ?? 600);

  return http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    let route = "unmatched";
    let own = false;
    const answer = (r: Response) => {
      send(res, r, own);
      try {
        opts.onResponse?.(route, METHODS.has(method) ? method : "other", r.status);
      } catch {
        // metrics never fail a request
      }
    };
    const handle = async (): Promise<Response> => {
      const rawUrl = req.url ?? "/";
      const q = rawUrl.indexOf("?");
      const path = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
      const m = opts.router.match(path);
      if (!m) {
        return errorResponse(new ApiError(404, "not_found", "no such route"));
      }
      ({ path: route, own } = m.route);
      if (method === "OPTIONS" && !own) {
        return {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": [...m.route.methods.keys(), "OPTIONS"].join(", "),
            "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
            "Access-Control-Max-Age": "86400",
          },
        };
      }
      // HEAD is GET without the body, which `node:http` leaves out by itself.
      const handler = m.route.methods.get(method === "HEAD" ? "GET" : method);
      if (!handler) {
        return {
          status: 405,
          body: { error: "bad_request", message: "method not allowed" },
          headers: { Allow: [...m.route.methods.keys(), ...(own ? [] : ["OPTIONS"])].join(", ") },
        };
      }
      const { trustProxy } = opts;
      const forwarded = req.headers[trustProxy === true ? "x-forwarded-for" : trustProxy || ""];
      const hops = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
      const ip = hops.at(-1) ?? req.socket.remoteAddress ?? "";
      const countClient = () => {
        if (!allow(clientKey(ip))) {
          throw new ApiError(429, "rate", "rate limited", {}, 60);
        }
      };
      const head: Head = {
        method,
        path,
        url: `${opts.origin}${rawUrl}`,
        headers: req.headers,
        params: m.params,
        ip,
      };
      if (m.route.admission) {
        m.route.admission.admit(head, countClient);
      } else {
        countClient();
      }
      const maxBodyBytes = m.route.admission?.maxBodyBytes ?? opts.maxBodyBytes;
      if (declaredBytes(req.headers) > maxBodyBytes) {
        req.resume();
        throw tooLarge();
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > maxBodyBytes) {
          throw tooLarge();
        }
        chunks.push(c);
      }
      const rawBody = size > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined;
      let body: string | undefined;
      if (rawBody) {
        try {
          body = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
        } catch {
          throw new ApiError(400, "bad_request", "body is not valid UTF-8");
        }
      }
      return handler({ ...head, body, rawBody });
    };
    handle()
      .then(answer)
      .catch((e: unknown) => {
        if (e instanceof ApiError) {
          answer(errorResponse(e));
          return;
        }
        if (!req.complete) {
          // The client went away mid-body: nothing to answer and no server error, so it is
          // neither logged as one nor counted as a 500. (A fault after the whole body arrived
          // is one, even if the client has gone since.)
          opts.logger.debug("request aborted by the client");
          res.destroy();
          return;
        }
        opts.logger.error("request failed", { error: e });
        answer({ status: 500, body: { error: "internal", message: "internal error" } });
      });
  });
};
