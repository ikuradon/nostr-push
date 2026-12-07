/**
 * NIP-11 relay information document, for its `limitation` (REQ planning, `planner.ts`).
 *
 * Fetched under the same network rules as the relay's socket (`connection.ts`): the
 * canonical URL with `https:` for `wss:` (`http:` for `ws:`, only where `ws:` is allowed),
 * resolved and checked against the private ranges unless the operator allows private relays;
 * with a dial URL, its scheme, host and port with the canonical path and query, its lookup
 * rules, and `Host` set to the canonical host. No redirects, a size cap and a total timeout.
 * The dial URL is never logged or put in an error message.
 */
import http from "node:http";
import https from "node:https";
import { checkedLookup, dialLookup } from "../net.ts";
import { checkDialUrl, checkRelayUrl } from "./connection.ts";
import { type LimitValues, parseNip11Limits } from "./planner.ts";

export interface RelayInfoOptions {
  url: string;
  allowPrivate: boolean;
  dialUrl?: string | undefined;
  timeoutMs: number;
  maxBytes?: number;
}

const MAX_BYTES = 64 * 1024;

/** The relay's NIP-11 limits; rejects on any failure (the caller falls back). */
export const fetchRelayLimits = (o: RelayInfoOptions): Promise<LimitValues> =>
  new Promise((resolve, reject) => {
    let target: URL;
    let lookup: ReturnType<typeof checkedLookup>;
    const headers: Record<string, string> = { Accept: "application/nostr+json" };
    try {
      const canonical = checkRelayUrl(o.url, o.allowPrivate);
      if (o.dialUrl === undefined) {
        target = new URL(canonical);
        lookup = checkedLookup(o.allowPrivate);
      } else {
        const dial = checkDialUrl(o.dialUrl);
        target = new URL(`${dial.protocol}//${dial.host}${canonical.pathname}${canonical.search}`);
        lookup = dialLookup(dial.protocol === "ws:");
        headers.Host = canonical.host;
      }
      target.protocol = target.protocol === "ws:" ? "http:" : "https:";
    } catch {
      reject(new Error("relay URL refused"));
      return;
    }
    const max = o.maxBytes ?? MAX_BYTES;
    const mod = target.protocol === "https:" ? https : http;
    const req = mod.request(
      target,
      { method: "GET", headers, lookup: lookup as never, agent: false, timeout: o.timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > max) {
            req.destroy(new Error("too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          clearTimeout(total);
          if (res.statusCode !== 200) {
            reject(new Error(`status ${res.statusCode}`));
            return;
          }
          try {
            resolve(parseNip11Limits(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          } catch {
            reject(new Error("invalid document"));
          }
        });
        res.on("error", (e) => {
          clearTimeout(total);
          reject(e);
        });
      },
    );
    const total = setTimeout(() => req.destroy(new Error("timeout")), o.timeoutMs);
    total.unref();
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => {
      clearTimeout(total);
      reject(e);
    });
    req.end();
  });
