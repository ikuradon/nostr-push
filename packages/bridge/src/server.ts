/** HTTP front end of the bridge (node:http). */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type Bridge, type BridgeResult, safeEqual } from "./bridge.ts";
import type { Logger } from "./log.ts";
import type { Metrics } from "./metrics.ts";

class TooLarge extends Error {}

const readBody = (req: IncomingMessage, limit: number): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.removeAllListeners("data");
        req.resume();
        reject(new TooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on("error", reject);
  });

const send = (res: ServerResponse, r: BridgeResult, extra: Record<string, string> = {}) => {
  const headers: Record<string, string> = { ...extra, ...(r.headers ?? {}) };
  if (r.body === undefined) {
    res.writeHead(r.status, headers).end();
    return;
  }
  headers["content-type"] = "application/json";
  res.writeHead(r.status, headers).end(JSON.stringify(r.body));
};

const json = (b: Uint8Array): unknown => {
  try {
    return JSON.parse(Buffer.from(b).toString("utf8"));
  } catch {
    return undefined;
  }
};

const DELIVERY = /^\/v1\/apns\/([a-z]+)\/([A-Za-z0-9_-]{1,64})$/;
const HANDLE = /^\/v1\/handles\/([A-Za-z0-9_-]{1,64})(\/proof|\/token|\/verify)?$/;

const ROUTES = new Set([
  "/.well-known/nostr-push-bridge.json",
  "/healthz",
  "/metrics",
  "/v1/handles",
]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]);

/** The route as it stands in the metrics: the path itself holds a handle. */
const routeOf = (path: string): string => {
  if (ROUTES.has(path)) {
    return path;
  }
  if (DELIVERY.test(path)) {
    return "/v1/apns/:environment/:handle";
  }
  const h = HANDLE.exec(path);
  return h ? `/v1/handles/:handle${h[2] ?? ""}` : "unmatched";
};

export const createBridgeServer = (
  bridge: Bridge,
  opts: {
    maxBodyBytes: number;
    log: Logger;
    trustProxy?: boolean;
    metrics?: Metrics;
    metricsToken?: string;
  },
): Server => {
  let warned = false;
  const addressOf = (req: IncomingMessage): string => {
    const hop = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .at(-1)
      ?.trim();
    if (hop && !opts.trustProxy && !warned) {
      warned = true;
      opts.log.warn("a request came through a proxy: without TRUST_PROXY=1 all share one limit");
    }
    return (opts.trustProxy && hop) || (req.socket.remoteAddress ?? "");
  };
  return createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0] as string;
    const method = req.method ?? "GET";
    const { metrics } = opts;
    if (metrics) {
      const known = METHODS.has(method) ? method : "other";
      res.on("finish", () => metrics.request(routeOf(path), known, res.statusCode));
    }
    try {
      if (path === "/.well-known/nostr-push-bridge.json") {
        const cors = { "access-control-allow-origin": "*" };
        if (method === "OPTIONS") {
          send(res, { status: 204 }, { ...cors, "access-control-allow-methods": "GET" });
        } else if (method === "GET") {
          send(
            res,
            { status: 200, body: bridge.keyDocument() },
            {
              ...cors,
              "cache-control": "max-age=300",
            },
          );
        } else {
          send(res, { status: 405, body: { error: "method" } });
        }
        return;
      }
      if (path === "/healthz") {
        send(res, bridge.health());
        return;
      }
      if (path === "/metrics" && metrics) {
        const expected = opts.metricsToken ? `Bearer ${opts.metricsToken}` : undefined;
        if (expected && !safeEqual(req.headers.authorization ?? "", expected)) {
          send(res, { status: 401, body: { error: "auth" } });
          return;
        }
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(metrics.text());
        return;
      }
      const d = DELIVERY.exec(path);
      if (d && method === "POST") {
        // Authenticate (VAPID, handle, bound key) before reading or limiting the body, so an
        // unauthenticated sender learns nothing from the size check either.
        const row = await bridge.authorizeDelivery(d[1] as string, d[2] as string, req.headers);
        if (!("handle" in row)) {
          send(res, row, { connection: "close" });
          return;
        }
        send(res, await bridge.forward(row, req.headers, await readBody(req, opts.maxBodyBytes)));
        return;
      }
      const body = await readBody(req, opts.maxBodyBytes);
      const auth = req.headers.authorization;
      if (path === "/v1/handles" && method === "POST") {
        send(res, await bridge.issueHandle(auth, json(body), addressOf(req)));
        return;
      }
      const h = HANDLE.exec(path);
      if (h) {
        const handle = h[1] as string;
        if (h[2] === "/proof" && method === "POST") {
          send(res, bridge.issueProof(handle, auth, json(body)));
          return;
        }
        if (h[2] === "/token" && method === "PUT") {
          send(res, await bridge.updateToken(handle, auth, json(body), addressOf(req)));
          return;
        }
        if (h[2] === "/verify" && method === "POST") {
          send(res, bridge.verify(handle, auth, json(body)));
          return;
        }
        if (h[2] === undefined && method === "DELETE") {
          send(res, bridge.revoke(handle, auth));
          return;
        }
      }
      send(res, { status: 404, body: { error: "not_found" } });
    } catch (e) {
      if (e instanceof TooLarge) {
        send(res, { status: 413, body: { error: "too_large" } }, { connection: "close" });
        return;
      }
      if (!req.complete) {
        // The client went away in the middle of its body: nobody to answer, and no fault here.
        res.destroy();
        return;
      }
      opts.log.error("request failed", { error: e instanceof Error ? e.name : "unknown" });
      if (!res.headersSent) {
        send(res, { status: 500, body: { error: "internal" } });
      }
    }
  });
};

export const listen = async (server: Server, port: number, host: string): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
  return (server.address() as AddressInfo).port;
};
