/** Which of the user's relays can call: those whose NIP-11 document says `"9a"`, never a guess. */
import { type GatewayMetadata, gatewayOrigin, supports9a } from "@nostr-push/protocol";
import { nip11Fetch, nip11Url, normalizeRelays } from "../relays.ts";
import type { Look } from "./record.ts";

const NIP11_TIMEOUT_MS = 5_000;
/** At most this many relays are asked in one look. */
const MAX_ASKED = 20;
/** Without `max_nip9a_relays` in the metadata. */
const DEFAULT_MAX_RELAYS = 10;
const HOUR_MS = 3_600_000;
const LOOK_TTL_MS = 24 * HOUR_MS;

/** `undefined`: its document could not be read, which says neither yes nor no. */
export const calls = async (fetchFn: typeof fetch, relay: string): Promise<boolean | undefined> => {
  try {
    return supports9a(await nip11Fetch(fetchFn, NIP11_TIMEOUT_MS)(nip11Url(relay) as string));
  } catch {
    return undefined;
  }
};

/** Reached over TLS (or on this machine): the event that goes there carries a secret. */
const isPrivate = (relay: string): boolean => {
  try {
    gatewayOrigin(nip11Url(relay) as string);
    return true;
  } catch {
    return false;
  }
};

/** Relays the gateway may register calls of: not those it reads itself. */
export const eligible = (relays: readonly unknown[], meta: GatewayMetadata): string[] => {
  const attached = normalizeRelays(meta.attached_relays);
  return normalizeRelays(relays).filter((r) => isPrivate(r) && !attached.includes(r));
};

export const maxRelays = (meta: GatewayMetadata): number =>
  meta.limits?.max_nip9a_relays ?? DEFAULT_MAX_RELAYS;

export const lookIsDue = (look: Look | undefined, now: number): boolean =>
  !look || now - look.at >= (look.unsure ? HOUR_MS : LOOK_TTL_MS);

/**
 * Asks `approved` (the user's read relays) and those `registered`. An empty list is what a failed
 * lookup looks like too, so the relays of the last look stay then.
 */
export const lookAt = async (
  fetchFn: typeof fetch,
  meta: GatewayMetadata,
  approved: readonly string[],
  registered: readonly string[],
  last: Look | undefined,
  now: number,
): Promise<Look> => {
  const known = approved.length > 0;
  const mine = known ? eligible(approved, meta) : (last?.yes ?? []);
  const asked = [...new Set([...registered, ...mine])].slice(0, MAX_ASKED);
  const answers = new Map(
    await Promise.all(asked.map(async (r) => [r, await calls(fetchFn, r)] as const)),
  );
  const before = [...registered, ...(last?.yes ?? [])];
  return {
    at: now,
    yes: asked.filter((r) => mine.includes(r) && (answers.get(r) ?? before.includes(r))),
    no: asked.filter((r) => answers.get(r) === false),
    ...((known && mine.length === 0) || [...answers.values()].some((a) => a !== undefined)
      ? {}
      : { unsure: true }),
  };
};
