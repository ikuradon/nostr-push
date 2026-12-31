/**
 * `MODE=personal` (GUIDE §1.15): a gateway for one person, which may sign in at relays as them. What
 * the mode sets, and what it cannot go together with.
 */
import { nip19 } from "nostr-tools";
import type { ConfigInput } from "./config.ts";

/** What makes the mode. An operator who says otherwise wants another one. */
const FIXED = [
  ["access", "ACCESS", "closed"],
  ["watchExternal", "WATCH_EXTERNAL", true],
  ["externalDm", "EXTERNAL_DM", true],
  ["acceptNip9a", "ACCEPT_NIP9A", true],
] as const;

/** One person has ten devices and thirty relays at most. */
const REGISTRATIONS = 10;
const RELAYS = 10;

/** `OWNER`. Only an `npub`: nobody can see whether 64 hex digits are the secret key by mistake. */
export const ownerPubkey = (value: string): string => {
  try {
    const { type, data } = nip19.decode(value.trim());
    if (type === "npub") {
      return data;
    }
  } catch {
    // Not repeated here: it may be a secret key.
  }
  throw new Error("OWNER takes the npub of the one person this server is for, never a secret key");
};

/** The settings of the mode around what the operator gave. */
export const personal = <C extends ConfigInput>(given: C, owner: string): C => {
  const against: string[] = FIXED.filter(
    ([key, , value]) => given[key] !== undefined && given[key] !== value,
  ).map(([key, name]) => `${name}=${given[key] === false ? 0 : String(given[key])}`);
  if ([...(given.approvedPubkeys ?? [])].some((pubkey) => pubkey !== owner)) {
    against.push("APPROVED_PUBKEYS (it is for OWNER alone)");
  }
  if (against.length > 0) {
    throw new Error(`MODE=personal contradicts ${against.join(", ")}: leave it out`);
  }
  return {
    ...given,
    ...Object.fromEntries(FIXED.map(([key, , value]) => [key, value])),
    approvedPubkeys: new Set([owner]),
    // Without an attached relay whoever calls has decided what its user may read.
    ...(given.dm === undefined && (given.attachedRelays ?? []).length === 0 ? { dm: true } : {}),
    limits: {
      max_subscriptions_per_pubkey: REGISTRATIONS,
      max_extra_relays: RELAYS,
      max_read_relays: RELAYS,
      ...given.limits,
    },
    capacity: { maxSubscriptions: REGISTRATIONS, ...given.capacity },
    // Nobody else can register, so there is nobody to hold back.
    createsPerHour: { perClient: 0, perPushOrigin: 0, ...given.createsPerHour },
    guest: { newRelaysPerHour: 6 * RELAYS, ...given.guest },
  };
};
