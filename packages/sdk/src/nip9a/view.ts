/** What is to do, and what the app sees of it (never an address). */
import type { FilterGroup } from "@nostr-push/protocol";
import type { Look, Registration } from "./record.ts";
import { asksFor, groupsOf, sends, type Wanted } from "./registration.ts";
import { STATUS_TEXT } from "./statements.ts";
import type { Nip9aRelayState, Nip9aState, Nip9aStatus } from "./types.ts";

/** A read and a PATCH, each with NIP-98. */
export const GATEWAY_SIGNATURES = 2;
/** A refused revision older than this (s) is signed anew on a tap: relays refuse old events. */
const STALE_REFUSAL_S = 3600;

export interface Plan {
  /** The relays to be registered, those that are already first. */
  targets: string[];
  /** The gateway has to give out or take back an address. */
  patch: boolean;
  /** The relays that need a new revision. */
  sign: string[];
  signatures: number;
}

export const planOf = (
  regs: readonly Registration[],
  look: Look | undefined,
  wanted: Wanted,
  max: number,
  nowSeconds: number,
): Plan => {
  const targets = [
    ...regs.map((r) => r.url).filter((url) => !look || look.yes.includes(url)),
    ...(look?.yes ?? []).filter((url) => !regs.some((r) => r.url === url)),
  ].slice(0, max);
  if (groupsOf(wanted).length === 0) {
    // Nothing is enabled: there is nothing to ask a relay for, and no need for an address.
    return { targets, patch: false, sign: [], signatures: 0 };
  }
  const regOf = (url: string) => regs.find((r) => r.url === url && !r.lost);
  const patch = targets.some((url) => !regOf(url)) || regs.some((r) => !targets.includes(r.url));
  const sign = targets.filter((url) => {
    const reg = regOf(url);
    const event = reg?.event;
    const refusedLongAgo =
      (reg?.problem?.type === "refused" || reg?.problem?.type === "notHeld") &&
      event !== undefined &&
      nowSeconds - event.created_at > STALE_REFUSAL_S;
    return !event || !asksFor(event, wanted) || refusedLongAgo;
  });
  return { targets, patch, sign, signatures: sign.length + (patch ? GATEWAY_SIGNATURES : 0) };
};

/** NIP-WP "Acceptance": the revision the relay took has the kinds, and it fetched the challenge. */
const covers = (reg: Registration | undefined, wanted: Wanted): FilterGroup[] => {
  const kinds = reg?.taken?.kinds;
  return kinds && reg.callbackState === "on"
    ? groupsOf(wanted).filter((g) => sends(kinds, wanted, g))
    : [];
};

const relayState = (
  url: string,
  reg: Registration | undefined,
  look: Look | undefined,
  wanted: Wanted,
): Nip9aRelayState => {
  const offered = !look?.no.includes(url);
  const live = offered && !reg?.lost ? reg : undefined;
  const covered = covers(live, wanted);
  const pending = groupsOf(wanted).filter((g) => !covered.includes(g));
  // Once the relay has the latest revision, only a refused signature for the next one is left.
  const settled = live?.taken !== undefined && live.taken.id === live.event?.id;
  const open = !settled || (live?.problem?.type === "signature" && pending.length > 0);
  const problem = !offered
    ? { type: "notOffered" as const, message: null }
    : reg?.lost
      ? { type: "address" as const, message: null }
      : open
        ? live?.problem
        : undefined;
  const state = live?.taken ? (live.callbackState ?? "pending") : "missing";
  return {
    url,
    state,
    covers: covered,
    pending,
    problem: problem?.type ?? null,
    message: problem?.message ?? (state === "degraded" ? (live?.gatewayMessage ?? null) : null),
  };
};

export const stateOf = (
  status: Nip9aStatus,
  more: Partial<Pick<Nip9aState, "relays" | "signatures" | "busy">> = {},
): Nip9aState => ({
  status,
  statement: { id: status, en: STATUS_TEXT[status] },
  relays: [],
  signatures: 0,
  busy: false,
  ...more,
});

/** `regs`: `undefined` while the user has not connected the relays. */
export const viewOf = (
  regs: readonly Registration[] | undefined,
  look: Look | undefined,
  wanted: Wanted,
  max: number,
  nowSeconds: number,
  busy: boolean,
): Nip9aState => {
  if (!regs && !look) {
    return stateOf("unknown", { busy });
  }
  const plan = planOf(regs ?? [], look, wanted, max, nowSeconds);
  const relays = [...new Set([...plan.targets, ...(regs ?? []).map((r) => r.url)])].map((url) =>
    relayState(
      url,
      regs?.find((r) => r.url === url),
      look,
      wanted,
    ),
  );
  const status: Nip9aStatus =
    relays.length === 0
      ? "noRelays"
      : !regs
        ? "off"
        : relays.some((r) => r.pending.length > 0)
          ? "incomplete"
          : "on";
  return stateOf(status, { relays, signatures: plan.signatures, busy });
};
