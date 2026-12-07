/** `push_origins` matching (NIP-WP "Discovery") and same-origin tests for endpoint replacement. */
import type { PushOrigin } from "./types.ts";

export const endpointOrigin = (endpoint: string): string => new URL(endpoint).origin;

const hostOf = (origin: string): { scheme: string; host: string; port: string } => {
  const u = new URL(origin);
  return { scheme: u.protocol, host: u.hostname, port: u.port };
};

/**
 * Finds the `push_origins` entry matching an endpoint. `https://*.<suffix>` matches any
 * host ending in `.<suffix>` on the default port only. An exact entry wins over a wildcard,
 * a longer suffix over a shorter.
 */
export const matchPushOrigin = (
  endpoint: string,
  pushOrigins: readonly PushOrigin[],
): PushOrigin | undefined => {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return undefined;
  }
  const exact = pushOrigins.find((p) => !p.origin.includes("*") && p.origin === u.origin);
  if (exact) {
    return exact;
  }
  let best: { entry: PushOrigin; len: number } | undefined;
  for (const p of pushOrigins) {
    const m = /^(https?):\/\/\*\.([^/:]+)$/.exec(p.origin);
    if (!m) {
      continue;
    }
    const suffix = (m[2] as string).toLowerCase();
    if (`${m[1]}:` !== u.protocol || u.port !== "") {
      continue;
    }
    if (u.hostname.endsWith(`.${suffix}`) && (!best || suffix.length > best.len)) {
      best = { entry: p, len: suffix.length };
    }
  }
  return best?.entry;
};

/**
 * Same origin for `PUT /endpoint` with a bearer token: same scheme, host and port, or the
 * same `push_origins` entry.
 */
export const sameEndpointOrigin = (
  oldEndpoint: string,
  newEndpoint: string,
  pushOrigins: readonly PushOrigin[] = [],
): boolean => {
  const a = hostOf(endpointOrigin(oldEndpoint));
  const b = hostOf(endpointOrigin(newEndpoint));
  if (a.scheme === b.scheme && a.host === b.host && a.port === b.port) {
    return true;
  }
  const ea = matchPushOrigin(oldEndpoint, pushOrigins);
  return ea !== undefined && ea === matchPushOrigin(newEndpoint, pushOrigins);
};
