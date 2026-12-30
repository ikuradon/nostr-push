/**
 * Relays whose operators do not want to be watched (`BLOCKED_RELAYS`): never asked, whoever names
 * them. A host counts with all below it and whatever port or path; an address with a path is one
 * relay of a host that has several.
 */
import { normalizeRelayUrl } from "@nostr-push/protocol";
import { atHost } from "../bridge.ts";

export interface BlockedRelays {
  hosts: readonly string[];
  urls: readonly string[];
}

export const blockedRelays = (entries: readonly string[]): BlockedRelays => {
  const hosts: string[] = [];
  const urls: string[] = [];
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
        urls.push(normal);
      }
    } catch {
      throw new Error("BLOCKED_RELAYS takes relay addresses and host names");
    }
  }
  return { hosts, urls };
};

export const isBlocked = (url: string, blocked: BlockedRelays): boolean =>
  atHost(url, blocked.hosts) || blocked.urls.includes(url);
