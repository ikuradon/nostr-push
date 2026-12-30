/**
 * Relays whose operators do not want to be watched (`BLOCKED_RELAYS`): never asked, whoever names
 * them. A host counts with all below it and whatever port or path; an address with a path is one
 * relay of a host that has several.
 */
import { normalizeRelayUrl } from "@nostr-push/protocol";
import { atHost } from "../bridge.ts";

export interface BlockedRelays {
  hosts: readonly string[];
  /** Addresses with a path, as `keyOf` writes them, and the query if the operator named one. */
  urls: readonly { key: string; search: string }[];
}

/** One spelling for host and path: most servers take a slash more or an escaped letter for the same. */
const keyOf = ({ host, pathname }: URL): string => {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Not escaped, then.
  }
  return host.replace(/\.(?=:|$)/, "") + path.replace(/\/+/g, "/").replace(/\/$/, "");
};

export const blockedRelays = (entries: readonly string[]): BlockedRelays => {
  const hosts: string[] = [];
  const urls: BlockedRelays["urls"][number][] = [];
  for (const entry of entries) {
    let url: URL;
    try {
      const normal = normalizeRelayUrl(/^wss?:\/\//i.test(entry) ? entry : `wss://${entry}`);
      url = new URL(normal);
      if (url.hostname.includes("*")) {
        throw new Error("no wildcards");
      }
      if (url.pathname === "/" && url.search === "") {
        hosts.push(url.hostname.replace(/\.$/, ""));
      } else {
        urls.push({ key: keyOf(url), search: url.search });
      }
    } catch {
      throw new Error("BLOCKED_RELAYS takes relay addresses and host names");
    }
  }
  return { hosts, urls };
};

export const isBlocked = (url: string, blocked: BlockedRelays): boolean => {
  if (atHost(url, blocked.hosts)) {
    return true;
  }
  const u = new URL(url);
  const key = keyOf(u);
  return blocked.urls.some((b) => b.key === key && (b.search === "" || b.search === u.search));
};
