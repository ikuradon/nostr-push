/**
 * Outbound HTTP under the endpoint rules (GUIDE §1.9): `https:` only, no userinfo, resolve
 * and refuse loopback, private, link-local, CGNAT, multicast, unique-local and unspecified
 * addresses (IPv4, IPv6, IPv4-mapped), connect only to the checked address, no redirects,
 * connect and total timeouts.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  // Unspecified, loopback and the deprecated IPv4-compatible block.
  ["::", 96],
  ["::1", 128],
  // Discard-only, Teredo, 6to4 (both embed or reach IPv4 addresses), documentation.
  ["100::", 64],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fec0::", 10],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

export const isPrivateAddress = (address: string): boolean => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    return blocked.check(mapped[1] as string, "ipv4");
  }
  const family = isIP(address);
  if (family === 4) {
    return blocked.check(address, "ipv4");
  }
  if (family === 6) {
    return blocked.check(address, "ipv6");
  }
  return true;
};

export class EndpointRefused extends Error {}

export interface NetPolicy {
  /** Development and tests only: allow `http:` and private addresses. */
  allowInsecure: boolean;
}

/** Synchronous URL checks done before storing an endpoint. */
export const checkUrl = (raw: string, policy: NetPolicy, scheme = "https:"): URL => {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new EndpointRefused("invalid URL");
  }
  if (u.username || u.password) {
    throw new EndpointRefused("userinfo not allowed");
  }
  const insecure = scheme === "https:" ? "http:" : "ws:";
  if (u.protocol !== scheme && !(policy.allowInsecure && u.protocol === insecure)) {
    throw new EndpointRefused(`scheme must be ${scheme}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!policy.allowInsecure && isIP(host) && isPrivateAddress(host)) {
    throw new EndpointRefused("private address");
  }
  return u;
};

export type LookupFn = (
  hostname: string,
  options: object,
  cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
) => void;

const internal = new BlockList();
for (const [net, prefix] of [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  internal.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  internal.addSubnet(net, prefix, "ipv6");
}

/**
 * Internal-network addresses only (RFC 1918, loopback, link-local, IPv6 ULA): narrower than
 * "not public", which also covers translation and tunnel prefixes (NAT64, 6to4, Teredo,
 * CGNAT) whose traffic may leave the host's network.
 */
export const isInternalAddress = (address: string): boolean => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    return internal.check(mapped[1] as string, "ipv4");
  }
  const family = isIP(address);
  if (family === 4) {
    return internal.check(address, "ipv4");
  }
  return family === 6 && internal.check(address, "ipv6");
};

/** Whether a socket may go to an address. */
export type Accept = (address: string) => boolean;

/** Every address the name leads to is taken already (see `checkedLookup`). */
export class AddressTaken extends EndpointRefused {}

/**
 * A `lookup` for sockets that resolves, keeps the addresses `accept` allows and makes the
 * socket connect to the first of them (the address that was checked). Of those it takes the first
 * that is `free`.
 */
const filteredLookup =
  (accept: Accept, refusal: string, free: Accept = () => true): LookupFn =>
  (hostname, options, cb) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        cb(err, "");
        return;
      }
      const allowed = (addresses as LookupAddress[]).filter((a) => accept(a.address));
      const first = allowed.find((a) => free(a.address));
      if (!first) {
        cb(
          allowed.length > 0 ? new AddressTaken("address taken") : new EndpointRefused(refusal),
          "",
        );
        return;
      }
      if ((options as { all?: boolean }).all) {
        cb(null, [first]);
      } else {
        cb(null, first.address, first.family);
      }
    });
  };

/** A `lookup` that refuses private addresses (unless allowed), and those that are not `free`. */
export const checkedLookup = (allowPrivate: boolean, free?: Accept): LookupFn =>
  allowPrivate
    ? filteredLookup(() => true, "no address", free)
    : filteredLookup((a) => !isPrivateAddress(a), "no public address", free);

/**
 * A `lookup` for an operator's relay dial URL (trusted configuration, never user input): any
 * address, or with `privateOnly` (a `ws:` dial URL) internal addresses only
 * (`isInternalAddress`), so that plain `ws:` never leaves the internal network.
 */
export const dialLookup = (privateOnly: boolean): LookupFn =>
  privateOnly
    ? filteredLookup(isInternalAddress, "no private address")
    : filteredLookup(() => true, "no address");

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface RequestOptions {
  method: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** The connection ends there, and the answer has what came until then (default 64 KiB). */
  maxResponseBytes?: number;
}

/** One request without redirects to an address checked at connect time. */
export const safeRequest = (
  url: string,
  opts: RequestOptions,
  policy: NetPolicy,
): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = checkUrl(url, policy);
    } catch (e) {
      reject(e);
      return;
    }
    const lookup = checkedLookup(policy.allowInsecure);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      {
        method: opts.method,
        headers: {
          ...opts.headers,
          ...(opts.body ? { "Content-Length": String(opts.body.length) } : {}),
        },
        lookup: lookup as never,
        timeout: opts.connectTimeoutMs ?? 5000,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const max = opts.maxResponseBytes ?? 64 * 1024;
        const finish = () => {
          clearTimeout(total);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        };
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= max) {
            chunks.push(c);
            return;
          }
          // Whoever sends more than was asked for is not listened to any longer.
          finish();
          req.destroy();
        });
        res.on("end", finish);
        res.on("error", (e) => {
          clearTimeout(total);
          reject(e);
        });
      },
    );
    const total = setTimeout(() => req.destroy(new Error("timeout")), opts.totalTimeoutMs ?? 15000);
    req.on("timeout", () => req.destroy(new Error("connect timeout")));
    req.on("error", (e) => {
      clearTimeout(total);
      reject(e);
    });
    if (opts.body) {
      req.write(opts.body);
    }
    req.end();
  });

export const retryAfterSeconds = (h: string | string[] | undefined): number | undefined => {
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) {
    return undefined;
  }
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) {
    return Math.ceil(n);
  }
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, Math.ceil((t - Date.now()) / 1000));
};
