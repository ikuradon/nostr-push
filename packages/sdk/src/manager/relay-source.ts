/**
 * Approved relays for a tapped event (design §6.2, owner decision Q1 (b)): the app's
 * `relays` when given (authoritative, also when `[]`); otherwise the union of the account's
 * NIP-65 read relays, its `extra` relays at the gateway and, when its `attached` source is on,
 * the gateway's attached relays whose NIP-11 back-link was confirmed. `fallback_relays` are
 * used only to look up `kind:10002`, never approved. Never the payload's relay hint.
 */
import { KIND } from "@nostr-push/protocol";
import type { RecordStore } from "@nostr-push/sw/store";
import { type EventFetcher, nip65ReadRelays, normalizeRelays, queryVerified } from "../relays.ts";
import type { Verifier } from "../verifier.ts";
import { withTimeout } from "./platform.ts";
import type { LoadedGateway } from "./settings.ts";
import type { ManagerState } from "./state.ts";
import type { RelaySource } from "./types.ts";

/** The cached NIP-65 read relays of an account (never written by the Service Worker). */
export const nip65Key = (pubkey: string): string => `manager\nnip65\n${pubkey}`;
const NIP65_TTL_MS = 86_400_000;

interface Nip65Cache {
  relays: string[];
  createdAt: number;
  at: number;
}

export interface RelayCtx {
  store(): RecordStore;
  now(): number;
  fetcher(): EventFetcher;
  /** Checks the signature of every fetched event (after the SDK's own checks). */
  readonly verifier: Verifier;
  /** The loaded gateway, after a load that is in flight. */
  loaded(): Promise<LoadedGateway | undefined>;
  read(): Promise<ManagerState>;
  cached(): ManagerState | undefined;
}

/**
 * The account's NIP-65 read relays: the cache when younger than 24 h, else the newest
 * verified `kind:10002` from `lookup` (a cached list is kept when nothing newer is found).
 */
export const readRelaysOf = async (
  ctx: RelayCtx,
  account: string,
  lookup: readonly string[],
  timeoutMs: number,
): Promise<string[]> => {
  const store = ctx.store();
  const key = nip65Key(account);
  let cache = await store.getValue<Nip65Cache>(key).catch(() => undefined);
  if (!(Array.isArray(cache?.relays) && typeof cache.createdAt === "number")) {
    cache = undefined;
  }
  if (cache && ctx.now() - cache.at < NIP65_TTL_MS) {
    return normalizeRelays(cache.relays);
  }
  const [newest] = (
    await queryVerified(
      ctx.fetcher(),
      { kinds: [KIND.relayList], authors: [account], limit: 1 },
      lookup,
      { timeoutMs, verify: ctx.verifier },
    )
  )
    .map((v) => v.event)
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  if (newest) {
    if (!cache || newest.created_at > cache.createdAt) {
      cache = { relays: nip65ReadRelays(newest), createdAt: newest.created_at, at: 0 };
    }
    cache.at = ctx.now();
    await store.setValue(key, cache).catch(() => undefined);
  }
  return normalizeRelays(cache?.relays ?? []);
};

/**
 * The approved relays for a tap of `account` notified by the gateway `origin` (routing
 * `gateway`), within `budgetMs`. A source that fails or times out gives `[]`.
 */
export const approvedRelays = async (
  ctx: RelayCtx,
  source: RelaySource | undefined,
  account: string,
  origin: string | null,
  budgetMs: number,
): Promise<string[]> => {
  const deadline = ctx.now() + budgetMs;
  const left = () => Math.max(0, deadline - ctx.now());
  const bounded = <T>(p: Promise<T>, fallback: T): Promise<T> =>
    withTimeout(p, left(), "relays").catch(() => fallback);
  if (source !== undefined) {
    const relays = await bounded(
      Promise.resolve().then(() => (typeof source === "function" ? source(account) : source)),
      [],
    );
    return Array.isArray(relays) ? normalizeRelays(relays) : [];
  }
  const gw = await bounded(ctx.loaded(), undefined);
  const own = gw !== undefined && gw.origin === origin;
  const confirmed = own && gw.attached ? await bounded(gw.attached, []) : [];
  const applied = (ctx.cached() ?? (await bounded(ctx.read(), undefined)))?.accounts[account]
    ?.applied?.relays;
  const nip65 = await bounded(
    readRelaysOf(
      ctx,
      account,
      [...confirmed, ...(own ? (gw.meta.fallback_relays ?? []) : [])],
      left(),
    ),
    [],
  );
  return normalizeRelays([
    ...nip65,
    ...(Array.isArray(applied?.extra) ? applied.extra : []),
    ...(applied?.attached === true ? confirmed : []),
  ]);
};
