/**
 * Uncoordinated gateway switch (GUIDE §5 "Switching gateways"). The old and new gateways
 * never talk to each other; the client moves its own copy of settings and lists.
 */
import {
  type BridgeProof,
  type Category,
  canonicalBase64url,
  type GatewayMetadata,
  type Nip9aRelay,
  type Nip07Signer,
  type NostrEvent,
  type PreferencesInput,
  type RelaysInput,
  type Settings,
  unsupportedSources,
} from "@nostr-push/protocol";
import type { RecordStore, RoutingRecord } from "@nostr-push/sw/store";
import { type CreateResult, NostrPushClient, type PushSubscriptionJson } from "./client.ts";
import { NostrPushError } from "./errors.ts";
import { throwIfAborted, withDeadline } from "./http.ts";
import { privateList } from "./private-list.ts";

export interface SwitchAccount {
  signer: Nip07Signer;
  label?: string | null;
  preferences?: PreferencesInput;
  relays?: RelaysInput;
  lists?: NostrEvent[];
  /**
   * The decrypted tags of the user's kind 10000 (GUIDE §5 step 4): the valid `p` tags are
   * encrypted to the new gateway's `pubkey` with `signer.nip44`. Pass them only after the app
   * showed `PRIVATE_MUTES_STATEMENTS` for the new gateway (its operator can read them). If the
   * signer refuses, the account is created without them (`has_private_mutes: false`).
   */
  privateMutes?: string[][];
}

export type Loss =
  | { pubkey: string; type: "access"; status: number; code: string | undefined }
  | { pubkey: string; type: "category"; value: string }
  | { pubkey: string; type: "source"; value: string }
  | { pubkey: string; type: "mute"; value: string }
  /** Private mutes the new gateway does not take (or the signer cannot encrypt). */
  | { pubkey: string; type: "privateMutes" };

/** What `SwitchNip9a` gets of a switch. */
export interface SwitchNip9aContext {
  /** Those that can register at the new gateway. */
  accounts: { pubkey: string; signer: Nip07Signer; relays?: RelaysInput }[];
  /** The new gateway. */
  metadata: GatewayMetadata;
  api: string;
  store: RecordStore;
  fetch: typeof fetch;
  /** Seconds. */
  now: () => number;
  signal: AbortSignal | undefined;
}

/** The relays that call the gateway (NIP-9A): `nip9aSwitch` of `@nostr-push/sdk/nip9a`. */
export interface SwitchNip9a {
  /**
   * After `confirm` and before the endpoint is released: the relays to register for each account,
   * the signatures agreed with the user. An account without an entry moves without them.
   */
  prepare(ctx: SwitchNip9aContext): Promise<Map<string, Nip9aRelay[]>>;
  /** After an account's create, before the old subscription is deleted. */
  register(
    ctx: SwitchNip9aContext,
    account: { pubkey: string; signer: Nip07Signer },
    relays: Nip9aRelay[],
    settings: Settings,
  ): Promise<{ done: string[]; missing: string[] }>;
}

export interface SwitchGatewayOptions {
  /** New gateway URL (reduced to its origin). */
  gateway: string;
  /** Every local account sharing this device's endpoint. */
  accounts: SwitchAccount[];
  store: RecordStore;
  /** Shown losses; return `true` to proceed. Called before the endpoint is released. */
  confirm: (losses: Loss[], metadata: GatewayMetadata) => Promise<boolean>;
  /**
   * Obtain an endpoint for the new key. Web: unsubscribe and subscribe again with the new
   * key. Native: obtain a new bridge handle and revoke the old one.
   */
  obtainEndpoint: (vapidPublicKey: string) => Promise<{
    subscription: PushSubscriptionJson;
    bridgeProof?: (pubkey: string) => Promise<BridgeProof>;
  }>;
  /** Step 5. Without it `relays.nip9a` goes to the new gateway as given and nothing is signed. */
  nip9a?: SwitchNip9a;
  fetch?: typeof fetch;
  now?: () => number;
  /** Bound on each network attempt of the switch (ms, default 30000). */
  timeoutMs?: number;
  /** Cancels the switch's requests. */
  signal?: AbortSignal;
}

export interface SwitchResult {
  status: "switched" | "cancelled";
  losses: Loss[];
  created: { pubkey: string; result: CreateResult }[];
  failed: { pubkey: string; error: unknown }[];
  /** Old subscriptions whose delete failed; retried by `retryRetiredDeletes`. */
  pendingDeletes: number;
  /** With the `nip9a` option: which relays took the new registration of an account. */
  nip9a?: { pubkey: string; done: string[]; missing: string[] }[];
}

/** What an account may name there: a category it asked for by name is no loss where it is offered. */
const categoriesOf = ({ preferences: p }: GatewayMetadata): string[] => [
  ...p.categories,
  ...(p.opt_in_categories ?? []),
];

const lossesFor = (pubkey: string, account: SwitchAccount, meta: GatewayMetadata): Loss[] => {
  const out: Loss[] = [];
  for (const c of account.preferences?.categories ?? []) {
    if (!categoriesOf(meta).includes(c)) {
      out.push({ pubkey, type: "category", value: c as Category });
    }
  }
  for (const t of Object.keys(account.preferences?.mutes ?? {})) {
    if (!meta.preferences.mutes.includes(t)) {
      out.push({ pubkey, type: "mute", value: t });
    }
  }
  for (const s of unsupportedSources(account.relays, meta)) {
    out.push({ pubkey, type: "source", value: s });
  }
  if (
    account.privateMutes &&
    privateList(account.privateMutes) !== "[]" &&
    !(meta.preferences.private_mutes && account.signer.nip44)
  ) {
    out.push({ pubkey, type: "privateMutes" });
  }
  return out;
};

/** Narrows an account's settings to what the new gateway advertises. */
const narrow = (account: SwitchAccount, meta: GatewayMetadata): SwitchAccount => {
  const prefs = account.preferences;
  if (!prefs) {
    return account;
  }
  const mutes = prefs.mutes
    ? Object.fromEntries(
        Object.entries(prefs.mutes).filter(([t]) => meta.preferences.mutes.includes(t)),
      )
    : undefined;
  const narrowed: PreferencesInput = { ...prefs };
  const isOffered = (c: string) => categoriesOf(meta).includes(c);
  if (prefs.categories) {
    narrowed.categories = prefs.categories.filter(isOffered);
  }
  if (typeof prefs.from === "object") {
    // The gateway refuses a sender filter for a category it does not have like the category itself.
    narrowed.from = Object.fromEntries(Object.entries(prefs.from).filter(([c]) => isOffered(c)));
  }
  if (mutes) {
    narrowed.mutes = mutes;
  }
  return { ...account, preferences: narrowed };
};

/**
 * Switch every local account on this endpoint to a new gateway:
 * (1) metadata and version, (2) access probe and losses, confirmed before releasing the
 * endpoint, (3) new endpoint, (4) creates with the client's own settings and lists,
 * (5) with the `nip9a` option a fresh `kind:30390` for each relay that calls, (6) retire and
 * best-effort bearer DELETE at the old gateway.
 */
export const switchGateway = async (opts: SwitchGatewayOptions): Promise<SwitchResult> => {
  const clients = opts.accounts.map(
    (a) =>
      new NostrPushClient({
        gateway: opts.gateway,
        store: opts.store,
        signer: a.signer,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
  );
  const first = clients[0];
  if (!first) {
    throw new Error("no accounts to switch");
  }
  const meta = await first.metadata(true);
  const newApi = await first.api();

  const losses: Loss[] = [];
  for (const [i, client] of clients.entries()) {
    const account = opts.accounts[i] as SwitchAccount;
    const pubkey = await client.pubkey();
    try {
      await client.list();
    } catch (e) {
      if (e instanceof NostrPushError && (e.status === 402 || e.status === 403)) {
        losses.push({ pubkey, type: "access", status: e.status, code: e.code });
      } else {
        throw e;
      }
    }
    losses.push(...lossesFor(pubkey, account, meta));
  }
  const empty = { created: [], failed: [], pendingDeletes: 0 };
  if (!(await opts.confirm(losses, meta))) {
    return { status: "cancelled", losses, ...empty };
  }

  const calls = opts.nip9a && {
    step: opts.nip9a,
    ctx: {
      accounts: (
        await Promise.all(
          opts.accounts.map(async ({ signer, relays }, i) => ({
            pubkey: await (clients[i] as NostrPushClient).pubkey(),
            signer,
            ...(relays ? { relays } : {}),
          })),
        )
      ).filter((a) => !losses.some((l) => l.pubkey === a.pubkey && l.type === "access")),
      metadata: meta,
      api: newApi,
      store: opts.store,
      fetch: opts.fetch ?? globalThis.fetch.bind(globalThis),
      now: opts.now ?? (() => Math.floor(Date.now() / 1000)),
      signal: opts.signal,
    },
  };
  const calling = await calls?.step.prepare(calls.ctx);

  const before = (await opts.store.listRecords()).filter((r) => r.gateway !== newApi && !r.retired);
  // Aborted while the user was deciding (or since): do not release the endpoint.
  throwIfAborted([opts.signal]);
  const { subscription, bridgeProof } = await opts.obtainEndpoint(
    canonicalBase64url(meta.vapid_public_key),
  );

  const created: SwitchResult["created"] = [];
  const failed: SwitchResult["failed"] = [];
  const registered: NonNullable<SwitchResult["nip9a"]> = [];
  for (const [i, client] of clients.entries()) {
    const pubkey = await client.pubkey();
    if (losses.some((l) => l.pubkey === pubkey && l.type === "access")) {
      failed.push({ pubkey, error: new Error("account cannot register at the new gateway") });
      continue;
    }
    const account = narrow(opts.accounts[i] as SwitchAccount, meta);
    const mutes = account.privateMutes && privateList(account.privateMutes);
    const privateMutes =
      mutes && mutes !== "[]" && meta.preferences.private_mutes
        ? await Promise.resolve()
            .then(() => account.signer.nip44?.encrypt(meta.pubkey, mutes))
            .catch(() => undefined)
        : undefined;
    const callers = calling?.get(pubkey) ?? [];
    const relays =
      calling && (account.relays || callers.length > 0)
        ? { ...account.relays, nip9a: callers }
        : account.relays;
    try {
      const result = await client.create({
        ...(privateMutes ? { privateMutes } : {}),
        subscription,
        vapidPublicKey: meta.vapid_public_key,
        ...(account.label !== undefined ? { label: account.label } : {}),
        ...(account.preferences ? { preferences: account.preferences } : {}),
        ...(relays ? { relays } : {}),
        ...(account.lists ? { lists: account.lists } : {}),
        ...(bridgeProof ? { bridgeProof: await bridgeProof(pubkey) } : {}),
      });
      created.push({ pubkey, result });
      if (calls) {
        registered.push({
          pubkey,
          ...(await calls.step
            .register(calls.ctx, { pubkey, signer: account.signer }, callers, result.settings)
            // The account has moved, whatever became of its relays.
            .catch(() => ({ done: [], missing: callers.map((r) => r.url) }))),
        });
      }
    } catch (error) {
      failed.push({ pubkey, error });
    }
  }

  for (const r of before) {
    await opts.store.putRecord({ ...r, retired: true });
  }
  const pendingDeletes = await retryRetiredDeletes(opts.store, opts.fetch, {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return {
    status: "switched",
    losses,
    created,
    failed,
    pendingDeletes,
    ...(opts.nip9a ? { nip9a: registered } : {}),
  };
};

/**
 * Best-effort bearer DELETE of retired subscriptions (call on every start). Returns the
 * number still pending. `204` and `404` both mean done. Each DELETE is bounded by
 * `timeoutMs` (default 30000); an aborted `signal` leaves the rest pending.
 */
export const retryRetiredDeletes = async (
  store: RecordStore,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<number> => {
  const retired = (await store.listRecords()).filter((r: RoutingRecord) => r.retired);
  let pending = 0;
  for (const r of retired) {
    try {
      const res = await withDeadline(
        (signal) =>
          fetchFn(`${r.gateway.replace(/\/$/, "")}/subscriptions/${encodeURIComponent(r.sub)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${r.token}` },
            signal,
          }),
        { signals: [opts.signal], timeoutMs: opts.timeoutMs ?? 30000 },
      );
      if (res.status === 204 || res.status === 404) {
        await store.deleteRecord(r.gateway, r.sub, r.to);
        continue;
      }
    } catch {
      // retried later
    }
    pending++;
  }
  return pending;
};
