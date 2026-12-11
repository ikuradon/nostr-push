/**
 * Prompt-free upkeep (`start`, triggers) and its foreground counterpart `repair` (design §5.1,
 * §5.4). Upkeep never signs, never prompts and never re-creates.
 */
import {
  dropLegacyOff,
  type Preferences,
  type PreferencesInput,
  type Settings,
} from "@nostr-push/protocol";
import type { RoutingRecord } from "@nostr-push/sw/store";
import { neverSigner } from "../binding.ts";
import type { NostrPushClient, PushSubscriptionJson } from "../client.ts";
import { EndpointExistsError, NeedsSignerError, NostrPushError } from "../errors.ts";
import { classifyError, type FailOutcome, fail, type Outcome, ok } from "../outcome.ts";
import { subscribeWithKey, subscriptionJson, subscriptionVapidKey } from "../push.ts";
import { retryRetiredDeletes } from "../switch.ts";
import type { Ctx } from "./context.ts";
import {
  adoptCreate,
  ensureGateway,
  gatewayInUseOutcome,
  isFail,
  notEnabled,
  subscribeFailure,
  unsubscribeIfUnused,
} from "./lifecycle.ts";
import { withTimeout } from "./platform.ts";
import {
  appliedOf,
  consentFor,
  createPreferences,
  enabledAccounts,
  type LoadedGateway,
  mergeFields,
  preferencesChange,
  wireOf,
} from "./settings.ts";
import {
  type AccountState,
  epochOf,
  isPublicCategory,
  liveRecordOf,
  type ManagerState,
  managedOf,
  needsMove,
  otherKey,
} from "./state.ts";
import type { ManagedSettings, PushManagerLike } from "./types.ts";

/** Bound on the browser's subscribe under the lock (ms). */
const SUBSCRIBE_TIMEOUT_MS = 30_000;

/** Errors after which only the foreground (signer, re-create) can help. */
const needsForeground = (e: unknown): boolean =>
  e instanceof NeedsSignerError ||
  (e instanceof EndpointExistsError && !e.removed) ||
  (e instanceof NostrPushError &&
    (e.status === 404 ||
      (e.status === 401 && e.code === "invalid_token") ||
      (e.status === 409 && (e.code === "gone" || e.code === "endpoint_exists"))));

/** Per account: `"repair"` (needs the foreground), `"ok"` (all checks passed), or unknown (left as is). */
type Verdict = "repair" | "ok";

/**
 * Background upkeep under the lock. Returns the accounts that now need `repair()`.
 */
export const upkeep = (ctx: Ctx): Promise<string[]> =>
  ctx.lock(async () => {
    const s = await ctx.read();
    const verdicts = new Map<string, Verdict>();
    const resub = new Map<string, string>();
    let finished = false;
    try {
      finished = await finishDisables(ctx, s);
    } catch {
      // Retried on the next trigger.
    }
    try {
      await checkAccounts(ctx, s, verdicts, resub);
    } catch {
      // Never throws: anything unexpected is retried on the next trigger.
    }
    try {
      await retryRetiredDeletes(ctx.store(), ctx.platform.fetch);
      if (finished) {
        await unsubscribeIfUnused(ctx);
      }
    } catch {
      // Retried on the next trigger.
    }
    const flagged: string[] = [];
    for (const account of enabledAccounts(s)) {
      const verdict = verdicts.get(account);
      const sub = resub.get(account);
      if (verdict === "repair") {
        flagged.push(account);
      }
      if (verdict === undefined && sub === undefined) {
        continue;
      }
      await ctx.commit(account, epochOf(s, account), "enabled", (cur) => {
        const { attention, ...rest } = cur;
        const next: AccountState = { ...rest, ...(sub !== undefined ? { sub } : {}) };
        if (verdict === "repair") {
          next.attention = "repair";
        } else if (verdict === undefined && attention) {
          next.attention = attention;
        }
        return next;
      });
    }
    return flagged;
  });

/**
 * A disable whose intent was written but whose cleanup never ran (the page went away while
 * it waited for the lock): retires the account's live records. Returns whether any was.
 */
const finishDisables = async (ctx: Ctx, s: ManagerState): Promise<boolean> => {
  const off = new Set(
    Object.entries(s.accounts)
      .filter(([, a]) => !a.enabled && a.epoch > 0)
      .map(([pubkey]) => pubkey),
  );
  if (off.size === 0) {
    return false;
  }
  const store = ctx.store();
  let retired = false;
  for (const r of await store.listRecords()) {
    if (off.has(r.to) && !r.retired) {
      await store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur && !cur.retired ? { ...cur, retired: true } : undefined,
      );
      retired = true;
    }
  }
  return retired;
};

const checkAccounts = async (
  ctx: Ctx,
  s: ManagerState,
  verdicts: Map<string, Verdict>,
  resub: Map<string, string>,
): Promise<void> => {
  const enabled = enabledAccounts(s);
  if (enabled.length === 0 || !s.device.gateway) {
    return;
  }
  // (1) Gate: an enabled account without a live record needs the foreground; never re-created here.
  let records = await ctx.records();
  const api = ctx.gateway()?.origin === s.device.gateway ? ctx.gateway()?.api : s.device.api;
  const live = new Map<string, RoutingRecord>();
  for (const account of enabled) {
    const r = liveRecordOf(records, api, account, s.accounts[account]?.sub);
    if (!r) {
      verdicts.set(account, "repair");
      continue;
    }
    live.set(account, r);
    if (r.sub !== s.accounts[account]?.sub) {
      resub.set(account, r.sub);
    }
  }
  if (live.size === 0) {
    return;
  }
  // (2) Metadata (refresh) and early activation codes.
  const gw = await ctx.loadGateway(s.device.gateway);
  if (isFail(gw)) {
    return;
  }
  const any = [...live.keys()][0] as string;
  try {
    await ctx.client(neverSigner(any), gw).resumePendingActivations();
  } catch {
    // Kept for the next start.
  }
  // (3) Permission: the state shows `attention: "permission"`; nothing else to do here.
  if (ctx.platform.notification?.permission !== "granted") {
    return;
  }
  // (4) The browser subscription against each enabled account's record.
  let pm: PushManagerLike;
  try {
    pm = await ctx.pushManager();
  } catch {
    return;
  }
  const current = await pm.getSubscription();
  const browserKey = current ? subscriptionVapidKey(current) : undefined;
  if (!current || (browserKey !== undefined && browserKey !== gw.key)) {
    // No subscription, or one for a rotated gateway key: resubscribing is foreground (GUIDE §5).
    for (const account of live.keys()) {
      verdicts.set(account, "repair");
    }
    return;
  }
  let subscription: PushSubscriptionJson;
  try {
    subscription = subscriptionJson(current);
  } catch {
    return;
  }
  for (const [account, r] of live) {
    if (otherKey(r, gw.key)) {
      verdicts.set(account, "repair");
      continue;
    }
    if (!needsMove(r, subscription.endpoint, gw.key)) {
      continue;
    }
    try {
      await ctx
        .client(neverSigner(account), gw)
        .replaceEndpoint(r.sub, subscription, { vapidPublicKey: gw.key });
      await ctx.update((st) => ({
        ...st,
        device: { ...st.device, endpoint: subscription.endpoint },
      }));
    } catch (e) {
      if (needsForeground(e)) {
        verdicts.set(account, "repair");
      }
      // EndpointExistsError with `removed`: re-pointed below. Offline / 5xx / 429: next trigger.
    }
  }
  // (5) Renew and flagged repairs, prompt-free.
  for (const account of live.keys()) {
    if (verdicts.get(account) === "repair") {
      continue;
    }
    try {
      const res = await ctx.client(neverSigner(account), gw).reconcile({
        subscription,
        pubkey: account,
        vapidPublicKey: gw.key,
        // A repair flag a foreground call set is cleared only after the record answered.
        ...(s.accounts[account]?.attention === "repair" ? { renewAfterSeconds: 0 } : {}),
      });
      records = await ctx.records();
      const now = liveRecordOf(records, gw.api, account, s.accounts[account]?.sub);
      if (!now) {
        verdicts.set(account, "repair");
        continue;
      }
      if (now.sub !== s.accounts[account]?.sub) {
        resub.set(account, now.sub);
      }
      const failures = res.failures.filter(
        (f) => f.id === now.sub || f.id === live.get(account)?.sub,
      );
      if (failures.some((f) => needsForeground(f.error) || f.code === "endpoint_exists")) {
        verdicts.set(account, "repair");
      } else if (failures.length === 0 && !now.endpointNeedsUpdate) {
        verdicts.set(account, "ok");
      }
    } catch {
      // Offline: next trigger.
    }
  }
};

/**
 * Re-create for `account` (foreground): desired categories with the record's other
 * preferences carried (from, mutes, …), adopted per design §5.4. Preferences the gateway no
 * longer accepts fall back to the categories alone, as `reconcile` does.
 */
const recreate = async (
  client: NostrPushClient,
  gw: LoadedGateway,
  s: ManagerState,
  a: AccountState,
  subscription: PushSubscriptionJson,
  stored: Preferences | undefined,
): Promise<{ settings: Settings; desired: ManagedSettings; pending?: AccountState["pending"] }> => {
  // A legacy `none` the record remembers is carried as what it meant (the category left out).
  const carry = stored && dropLegacyOff(stored);
  const consent = consentFor(a, gw.origin);
  const wanted: ManagedSettings = {
    categories:
      a.desired?.categories ??
      carry?.categories.filter(isPublicCategory) ??
      a.applied?.categories ??
      gw.info.categories,
    dm: a.desired?.dm ?? false,
    // A chosen filter, also "all" (`{}`), wins over the record's carried one.
    ...(a.desired?.from ? { from: a.desired.from } : {}),
  };
  // Applied `dm` counts only for the gateway it was applied at (the device gateway).
  const heldDm = a.applied?.dm === true && s.device.gateway === gw.origin;
  const wire = wireOf(wanted, gw, consent, heldDm);
  const create = (preferences: PreferencesInput) =>
    client.create({ subscription, vapidPublicKey: gw.key, preferences });
  let result: Awaited<ReturnType<NostrPushClient["create"]>>;
  try {
    result = await create(
      carry
        ? {
            ...carry,
            categories: wire.categories,
            ...(wire.from ? { from: Object.keys(wire.from).length > 0 ? wire.from : "all" } : {}),
          }
        : createPreferences(wire),
    );
  } catch (e) {
    const refusal =
      e instanceof NostrPushError &&
      e.status === 400 &&
      (e.code === "preference" || e.code === "too_many");
    if (!(carry && refusal)) {
      throw e;
    }
    result = await create(createPreferences(wire));
  }
  return adoptCreate(client, result, wire.desired, [], gw, consent);
};

export interface RepairOptions {
  /** Whether `subscribe` may be called (false for autoRepair: no gesture). */
  allowSubscribe: boolean;
  /**
   * Whether pending changes are applied (false for autoRepair: pending changes of both kinds
   * wait for the user's own `repair()`, design §5.4). Default true.
   */
  applyPending?: boolean;
}

/**
 * `repair`: the upkeep steps with the bound signer for the active account: resubscribe on a key
 * change or a dead endpoint, `replaceEndpoint` for every enabled account, re-create a missing
 * or invalid record, then apply pending changes of both kinds (design §5.1, §5.4).
 */
export const repair = async (ctx: Ctx, opts: RepairOptions): Promise<Outcome> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return fail("noAccount");
  }
  const first = await ctx.read();
  if (!first.accounts[account]?.enabled) {
    return notEnabled();
  }
  const epoch = epochOf(first, account);
  if (ctx.presence(account) === "none") {
    return fail("signerUnavailable", { detail: "readOnlySigner" });
  }
  const gw = await ensureGateway(ctx);
  if (isFail(gw)) {
    return gw;
  }
  if (first.device.gateway !== undefined && first.device.gateway !== gw.origin) {
    // Repair never moves the device to another gateway (a new `enable` there does).
    return gatewayInUseOutcome();
  }
  let pm: PushManagerLike;
  try {
    pm = await ctx.pushManager();
  } catch (e) {
    return fail("failed", { detail: "serviceWorker", cause: e });
  }
  const signer = ctx.opSigner(account);
  const refused = signer ? await ctx.verifyAccount(account) : fail("signerUnavailable");
  if (!signer || refused) {
    return refused as FailOutcome;
  }
  return ctx.lock(async () => {
    const s = await ctx.read();
    const a = s.accounts[account];
    if (epochOf(s, account) !== epoch || !a?.enabled) {
      return fail("cancelled");
    }
    if (ctx.account() !== account) {
      return fail("accountMismatch");
    }
    if (ctx.platform.notification?.permission !== "granted") {
      return fail("permissionDenied");
    }
    const client = ctx.client(signer, gw, account);
    const resubscribe = async (): Promise<PushSubscriptionJson | FailOutcome> => {
      if (!opts.allowSubscribe) {
        return fail("needsUserGesture", { detail: "resubscribe" });
      }
      try {
        const fresh = async () => {
          await (await pm.getSubscription())?.unsubscribe();
          return (await subscribeWithKey(pm, gw.key)).subscription;
        };
        // Under the lock: bounded, so a stuck push service cannot hold every tab.
        return await withTimeout(fresh(), SUBSCRIBE_TIMEOUT_MS, "subscribe");
      } catch (e) {
        return subscribeFailure(e);
      }
    };
    // The browser subscription: missing or for another key → a new one.
    const current = await pm.getSubscription();
    const browserKey = current ? subscriptionVapidKey(current) : undefined;
    let subscription: PushSubscriptionJson | FailOutcome;
    if (!current || (browserKey !== undefined && browserKey !== gw.key)) {
      subscription = await resubscribe();
    } else {
      try {
        subscription = subscriptionJson(current);
      } catch (e) {
        subscription = fail("failed", { detail: "pushService", cause: e });
      }
    }
    if (isFail(subscription)) {
      return subscription;
    }
    let sub: PushSubscriptionJson = subscription;
    let records = await ctx.records();
    let record = liveRecordOf(records, gw.api, account, a.sub);
    let next: {
      settings?: Settings;
      desired?: ManagedSettings;
      pending?: AccountState["pending"];
    } = {};
    let mustCreate = !record;

    // Other enabled accounts sharing the endpoint: bearer only (their own NIP-98 waits for their repair).
    const moveOthers = async (endpoint: PushSubscriptionJson) => {
      for (const other of enabledAccounts(s)) {
        if (other === account) {
          continue;
        }
        const r = liveRecordOf(records, gw.api, other, s.accounts[other]?.sub);
        if (r && needsMove(r, endpoint.endpoint, gw.key)) {
          try {
            await ctx
              .client(neverSigner(other), gw)
              .replaceEndpoint(r.sub, endpoint, { vapidPublicKey: gw.key, auth: "bearer" });
          } catch {
            // That account needs its own repair.
            await ctx.commit(other, epochOf(s, other), "enabled", (cur) => ({
              ...cur,
              attention: "repair",
            }));
          }
        }
      }
    };
    await moveOthers(sub);

    const move = async (r: RoutingRecord): Promise<"moved" | "create" | FailOutcome> => {
      try {
        await client.replaceEndpoint(r.sub, sub, { vapidPublicKey: gw.key });
        return "moved";
      } catch (e) {
        if (e instanceof EndpointExistsError && e.removed) {
          return "moved";
        }
        return needsForeground(e) ? "create" : classifyError(e);
      }
    };
    if (record && needsMove(record, sub.endpoint, gw.key)) {
      const moved = await move(record);
      if (isFail(moved)) {
        return moved;
      }
      mustCreate = moved === "create";
    }
    if (record && !mustCreate) {
      let res: Awaited<ReturnType<NostrPushClient["reconcile"]>>;
      try {
        // Every record is contacted (not only those due for renewal): a 404, an invalid token
        // or a dead endpoint is found now, not a day later.
        res = await client.reconcile({
          subscription: sub,
          pubkey: account,
          vapidPublicKey: gw.key,
          renewAfterSeconds: 0,
        });
      } catch (e) {
        return classifyError(e);
      }
      const from = record.sub;
      const re = res.recreated.find((x) => x.from === from);
      if (re) {
        next =
          re.preferences === "none" || re.preferences === "failed"
            ? {
                settings: re.settings,
                desired: {
                  ...managedOf(re.settings.preferences),
                  ...a.desired,
                },
                pending: {
                  kind: "followUp",
                  fields: ["categories", "dm", ...(a.desired?.from ? (["from"] as const) : [])],
                },
              }
            : { settings: re.settings, desired: managedOf(re.settings.preferences) };
      }
      const failure = res.failures.find((f) => f.id === from && f.code !== "endpoint_exists");
      const existsFailure = res.failures.find((f) => f.id === from && f.code === "endpoint_exists");
      if (existsFailure) {
        return classifyError(existsFailure.error);
      }
      if (failure) {
        const e = failure.error;
        if (e instanceof NostrPushError && e.status === 409 && e.code === "gone") {
          // The push endpoint is dead: a new one, then move the subscription.
          const fresh = await resubscribe();
          if (isFail(fresh)) {
            return fresh;
          }
          sub = fresh;
          await moveOthers(sub);
          const moved = await move(record);
          if (isFail(moved)) {
            return moved;
          }
          mustCreate = moved === "create";
        } else if (needsForeground(e)) {
          mustCreate = true;
        } else {
          return classifyError(e);
        }
      }
    }
    if (mustCreate) {
      try {
        next = await recreate(client, gw, s, a, sub, record?.preferences);
      } catch (e) {
        return classifyError(e);
      }
    }
    records = await ctx.records();
    record = liveRecordOf(records, gw.api, account, next.settings?.id ?? a.sub);
    if (!record) {
      return fail("needsRepair", { detail: "noRecord" });
    }
    // Pending changes of both kinds. An unaccepted user edit (a) outlives a re-create or an
    // adoption (it is applied below); a follow-up (b) follows the adoption rule (design §5.4).
    let pending = next.pending ?? (next.settings ? undefined : a.pending);
    let desired = next.desired ?? a.desired;
    if (a.pending?.kind === "edit") {
      pending = {
        kind: "edit",
        fields: [...new Set([...a.pending.fields, ...(next.pending?.fields ?? [])])],
      };
      desired = a.desired;
    }
    let applyError: unknown;
    let applied = next.settings;
    let stillPending = pending;
    if (pending && desired && opts.applyPending !== false) {
      const wanted = desired;
      const fields = pending.fields;
      const consent = consentFor(a, gw.origin);
      try {
        applied = await client.modify(record.sub, (cur) =>
          preferencesChange(
            cur,
            wireOf(
              mergeFields(cur, wanted, fields),
              gw,
              consent,
              cur.preferences.categories.includes("dm"),
            ),
          ),
        );
        desired = managedOf(applied.preferences);
        stillPending = undefined;
      } catch (e) {
        applyError = e;
      }
    }
    const recordSub = record.sub;
    const endpoint = sub.endpoint;
    const done = await ctx.commit(
      account,
      epoch,
      "enabled",
      (cur) => {
        const { pending: _p, attention: _a, ...rest } = cur;
        return {
          ...rest,
          sub: recordSub,
          ...(desired ? { desired } : {}),
          ...(applied ? { applied: appliedOf(applied) } : {}),
          ...(stillPending ? { pending: stillPending } : {}),
        };
      },
      (d) => ({ ...d, gateway: gw.origin, api: gw.api, vapidPublicKey: gw.key, endpoint }),
    );
    if (!done) {
      return fail("cancelled");
    }
    return applyError === undefined ? ok(undefined) : classifyError(applyError);
  });
};
