/**
 * HTTP front: routing, CORS (every route answers an unauthenticated OPTIONS), body limit
 * (`413 too_large`), JSON errors, per-IP rate limit.
 */
import http from "node:http";
import { CORS_ALLOW_HEADERS, CORS_HEADERS } from "@nostr-push/protocol";
import type { Logger } from "../log.ts";
import { ApiError } from "./errors.ts";

export interface Request {
  method: string;
  /** Path relative to the server root, without query. */
  path: string;
  /** Full public URL including query (for NIP-98 `u`). */
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string | undefined;
  params: Record<string, string>;
  ip: string;
}

export interface Response {
  status: number;
  body?: unknown;
  text?: string;
  contentType?: string;
  headers?: Record<string, string>;
}

export type Handler = (req: Request) => Promise<Response> | Response;

interface Route {
  pattern: RegExp;
  keys: string[];
  methods: Map<string, Handler>;
}

export class Router {
  readonly #routes: Route[] = [];

  add(method: string, path: string, handler: Handler): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_m, k: string) => {
        keys.push(k);
        return "([^/]+)";
      })}$`,
    );
    let route = this.#routes.find((r) => r.pattern.source === pattern.source);
    if (!route) {
      route = { pattern, keys, methods: new Map() };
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
        route.keys.forEach((k, i) => {
          params[k] = decodeURIComponent(m[i + 1] as string);
        });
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
  /** Requests per minute per IP. */
  rateLimitPerMinute?: number;
}

const baseHeaders = (): Record<string, string> => ({ ...CORS_HEADERS });

const send = (res: http.ServerResponse, r: Response): void => {
  const headers: Record<string, string> = { ...baseHeaders(), ...r.headers };
  let payload: string | undefined;
  if (r.text !== undefined) {
    payload = r.text;
    headers["Content-Type"] = r.contentType ?? "text/plain; charset=utf-8";
  } else if (r.body !== undefined) {
    payload = JSON.stringify(r.body);
    headers["Content-Type"] = "application/json";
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
  const buckets = new Map<string, { tokens: number; at: number }>();
  const limit = opts.rateLimitPerMinute ?? 600;
  const allow = (ip: string): boolean => {
    const now = Date.now();
    const b = buckets.get(ip) ?? { tokens: limit, at: now };
    b.tokens = Math.min(limit, b.tokens + ((now - b.at) / 60000) * limit);
    b.at = now;
    buckets.set(ip, b);
    if (buckets.size > 10000) {
      buckets.clear();
    }
    if (b.tokens < 1) {
      return false;
    }
    b.tokens -= 1;
    return true;
  };

  return http.createServer((req, res) => {
    const handle = async (): Promise<Response> => {
      const rawUrl = req.url ?? "/";
      const q = rawUrl.indexOf("?");
      const path = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
      const method = (req.method ?? "GET").toUpperCase();
      const m = opts.router.match(path);
      if (!m) {
        return errorResponse(new ApiError(404, "not_found", "no such route"));
      }
      if (method === "OPTIONS") {
        return {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": [...m.route.methods.keys(), "OPTIONS"].join(", "),
            "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
            "Access-Control-Max-Age": "86400",
          },
        };
      }
      const handler = m.route.methods.get(method);
      if (!handler) {
        return {
          status: 405,
          body: { error: "bad_request", message: "method not allowed" },
          headers: { Allow: [...m.route.methods.keys(), "OPTIONS"].join(", ") },
        };
      }
      const ip = req.socket.remoteAddress ?? "";
      if (!allow(ip)) {
        throw new ApiError(429, "rate", "rate limited", {}, 60);
      }
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > opts.maxBodyBytes) {
        req.resume();
        throw new ApiError(413, "too_large", "body too large");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > opts.maxBodyBytes) {
          throw new ApiError(413, "too_large", "body too large");
        }
        chunks.push(c);
      }
      const body = size > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
      return handler({
        method,
        path,
        url: `${opts.origin}${rawUrl}`,
        headers: req.headers,
        body,
        params: m.params,
        ip,
      });
    };
    handle()
      .then((r) => send(res, r))
      .catch((e: unknown) => {
        if (e instanceof ApiError) {
          send(res, errorResponse(e));
          return;
        }
        opts.logger.error("request failed", { error: e });
        send(res, { status: 500, body: { error: "internal", message: "internal error" } });
      });
  });
};
