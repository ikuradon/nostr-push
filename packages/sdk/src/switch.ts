/**
 * Uncoordinated gateway switch (GUIDE §5 "Switching gateways"). The old and new gateways
 * never talk to each other; the client moves its own copy of settings and lists.
 */
import {
  type BridgeProof,
  type Category,
  canonicalBase64url,
  type GatewayMetadata,
  type Nip07Signer,
  type NostrEvent,
  type PreferencesInput,
  type RelaysInput,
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
}

const lossesFor = (pubkey: string, account: SwitchAccount, meta: GatewayMetadata): Loss[] => {
  const out: Loss[] = [];
  for (const c of account.preferences?.categories ?? []) {
    if (!meta.preferences.categories.includes(c)) {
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
  if (prefs.categories) {
    narrowed.categories = prefs.categories.filter((c) => meta.preferences.categories.includes(c));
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
 * (6) retire and best-effort bearer DELETE at the old gateway. Step (5), fresh NIP-9A
 * `kind:30390` events, belongs to stage 2.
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

  const before = (await opts.store.listRecords()).filter((r) => r.gateway !== newApi && !r.retired);
  // Aborted while the user was deciding (or since): do not release the endpoint.
  throwIfAborted([opts.signal]);
  const { subscription, bridgeProof } = await opts.obtainEndpoint(
    canonicalBase64url(meta.vapid_public_key),
  );

  const created: SwitchResult["created"] = [];
  const failed: SwitchResult["failed"] = [];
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
    try {
      const result = await client.create({
        ...(privateMutes ? { privateMutes } : {}),
        subscription,
        vapidPublicKey: meta.vapid_public_key,
        ...(account.label !== undefined ? { label: account.label } : {}),
        ...(account.preferences ? { preferences: account.preferences } : {}),
        ...(account.relays ? { relays: account.relays } : {}),
        ...(account.lists ? { lists: account.lists } : {}),
        ...(bridgeProof ? { bridgeProof: await bridgeProof(pubkey) } : {}),
      });
      created.push({ pubkey, result });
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
  return { status: "switched", losses, created, failed, pendingDeletes };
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
