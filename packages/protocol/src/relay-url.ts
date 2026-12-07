/**
 * Relay URL normalisation (NIP-WP "Relay URLs"): lowercase scheme and host, IDNA to ASCII,
 * default port removed, empty path becomes `/`, other paths and the query kept byte for
 * byte, fragment dropped.
 *
 * WHATWG `URL` is used only for the authority (it performs IDNA/UTS-46 and drops default
 * ports for the special schemes `ws`/`wss`); path and query are copied verbatim because
 * `URL` would percent-encode them.
 */

const DEFAULT_PORTS: Record<string, string> = { ws: "80", wss: "443", http: "80", https: "443" };

export class RelayUrlError extends Error {}

const SPLIT = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^#]*)(?:#.*)?$/s;

export const normalizeRelayUrl = (input: string): string => {
  const trimmed = input.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting C0 controls is the point.
  if (/[\x00-\x20\x7f]/.test(trimmed)) {
    throw new RelayUrlError("control characters or whitespace in URL");
  }
  const m = SPLIT.exec(trimmed);
  if (!m) {
    throw new RelayUrlError("not an absolute URL with an authority");
  }
  const scheme = (m[1] as string).toLowerCase();
  const authority = m[2] as string;
  let rest = m[3] as string;
  if (scheme !== "ws" && scheme !== "wss") {
    throw new RelayUrlError("relay URL scheme must be ws or wss");
  }
  if (authority === "" || authority.includes("@")) {
    throw new RelayUrlError("missing host or userinfo present");
  }
  let host: string;
  try {
    const u = new URL(`${scheme}://${authority}/`);
    host = u.hostname;
    if (u.port !== "" && u.port !== DEFAULT_PORTS[scheme]) {
      host += `:${u.port}`;
    }
  } catch {
    throw new RelayUrlError("invalid host");
  }
  if (rest === "" || rest.startsWith("?")) {
    rest = `/${rest}`;
  }
  return `${scheme}://${host}${rest}`;
};

/** Normalises or returns `undefined` for an invalid URL. */
export const tryNormalizeRelayUrl = (input: string): string | undefined => {
  try {
    return normalizeRelayUrl(input);
  } catch {
    return undefined;
  }
};

export const sameRelay = (a: string, b: string): boolean => {
  const na = tryNormalizeRelayUrl(a);
  return na !== undefined && na === tryNormalizeRelayUrl(b);
};

/** Reduce a gateway URL entered by hand to its HTTPS origin (NIP-WP "Gateway identity"). */
export const gatewayOrigin = (input: string): string => {
  const u = new URL(input.includes("://") ? input : `https://${input}`);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error("gateway URL must be https (http is accepted for loopback development only)");
  }
  return u.origin;
};
