/** Foreground operations: enable, disable, edits, refresh, bearer calls, withClient (design §5.1). */
import type { Nip07Signer, Relays, Settings } from "@nostr-push/protocol";
import type { RoutingRecord } from "@nostr-push/sw/store";
import { neverSigner } from "../binding.ts";
import type { CreateResult, NostrPushClient, PushSubscriptionJson } from "../client.ts";
import { EndpointExistsError, NostrPushError } from "../errors.ts";
import { classifyError, type FailOutcome, fail, type Outcome, ok } from "../outcome.ts";
import { subscribeWithKey, subscriptionJson, subscriptionVapidKey } from "../push.ts";
import { retryRetiredDeletes } from "../switch.ts";
import { consentBinding, type DmConsent } from "./consent.ts";
import type { Ctx } from "./context.ts";
import { carryPrivateMutes, sentAfterCreate } from "./private-mutes.ts";
import {
  advertisedOnly,
  appliedOf,
  consentFor,
  createPreferences,
  gatewayInUse,
  type LoadedGateway,
  mergeFields,
  preferencesChange,
  publicApplied,
  pushSettingsOf,
  wireOf,
} from "./settings.ts";
import {
  type AccountState,
  checkFrom,
  epochOf,
  liveRecordOf,
  type ManagerState,
  managedOf,
  needsMove,
  type StoredDesired,
  withFrom,
} from "./state.ts";
import type {
  EnableInput,
  FromMap,
  LowLevelContext,
  ManagedSettings,
  PublicCategory,
  PushManagerLike,
  PushSettings,
} from "./types.ts";

export const isFail = (v: unknown): v is FailOutcome =>
  typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;

export const gatewayInUseOutcome = (): FailOutcome =>
  fail("refused", { detail: "gatewayInUse", action: "openSettings" });
export const notEnabled = (): FailOutcome => fail("refused", { detail: "notEnabled" });
const stale = (): FailOutcome => fail("cancelled", { detail: "staleConsent" });

/**
 * A foreground call found the subscription missing or invalid (404, invalid token, gone,
 * endpoint_exists): the account shows `attention: "repair"` (design §5.1).
 */
export const flagRepair = async (
  ctx: Ctx,
  account: string,
  epoch: number,
  e: unknown,
): Promise<FailOutcome> => {
  const out = classifyError(e);
  if (out.reason === "needsRepair") {
    await ctx.commit(account, epoch, "enabled", (cur) => ({ ...cur, attention: "repair" }));
  }
  return out;
};

/** The loaded gateway, else the device's (or configured) one loaded now. */
export const ensureGateway = async (ctx: Ctx): Promise<LoadedGateway | FailOutcome> => {
  const gw = ctx.gateway();
  if (gw) {
    return gw;
  }
  const target = ctx.gatewayTarget();
  return target === undefined ? fail("refused", { detail: "noGateway" }) : ctx.loadGateway(target);
};

/** A push service error from `subscribe` (design §3.2: the push service's AbortError is `failed`). */
export const subscribeFailure = (e: unknown): FailOutcome => {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "NotAllowedError"
    ? fail("needsUserGesture", { cause: e })
    : fail("failed", { detail: "pushService", cause: e });
};

/** Unsubscribes the browser unless a live record (of any account) still uses it. */
export const unsubscribeIfUnused = async (ctx: Ctx, pm?: PushManagerLike): Promise<boolean> => {
  try {
    if ((await ctx.store().listRecords()).some((r) => !r.retired)) {
      return false;
    }
    const manager = pm ?? (await ctx.pushManager());
    const sub = await manager.getSubscription();
    if (!sub) {
      return false;
    }
    await sub.unsubscribe();
    await ctx.update((s) => {
      const { endpoint: _gone, ...device } = s.device;
      return { ...s, device };
    });
    return true;
  } catch {
    return false;
  }
};

/** The browser still holds `subscription` (same endpoint and keys, and the same VAPID key). */
const stillSubscribed = async (
  pm: PushManagerLike,
  subscription: PushSubscriptionJson,
  key: string,
): Promise<boolean> => {
  const now = await pm.getSubscription();
  if (!now || now.endpoint !== subscription.endpoint) {
    return false;
  }
  try {
    const held = subscriptionJson(now);
    const k = subscriptionVapidKey(now);
    return (
      held.keys.p256dh === subscription.keys.p256dh &&
      held.keys.auth === subscription.keys.auth &&
      (k === undefined || k === key)
    );
  } catch {
    return false;
  }
};

/**
 * The gateway answered a create: what to keep (design §5.4). A follow-up L1 could not do is
 * pending (b); a re-create of a subscription that is not this exact request's (or that was
 * edited since) is adopted, unless the call carries an explicit user choice: then only the
 * fields the user chose (`explicit`) are PATCHed as an edit (pending (a) if that fails).
 */
export const adoptCreate = async (
  client: NostrPushClient,
  result: CreateResult,
  wanted: ManagedSettings,
  explicit: readonly (keyof ManagedSettings)[],
  gw: LoadedGateway,
  consent: boolean,
): Promise<{ settings: Settings; desired: ManagedSettings; pending?: AccountState["pending"] }> => {
  let settings = result.settings;
  if (result.incomplete.some((i) => i.stage === "settings")) {
    return {
      settings,
      desired: wanted,
      pending: {
        kind: "followUp",
        fields: ["categories", "dm", ...(wanted.from ? (["from"] as const) : [])],
      },
    };
  }
  const adopted = !result.created && !result.patched;
  if (adopted && explicit.length > 0) {
    try {
      settings = await client.modify(settings.id, (cur) =>
        preferencesChange(
          cur,
          wireOf(
            mergeFields(cur, wanted, explicit),
            gw,
            consent,
            cur.preferences.categories.includes("dm"),
          ),
        ),
      );
    } catch {
      const now = managedOf(settings.preferences);
      return {
        settings,
        desired: {
          categories: explicit.includes("categories") ? wanted.categories : now.categories,
          dm: explicit.includes("dm") ? wanted.dm : now.dm,
          // A pending choice stays as chosen, `{}` ("all") included.
          ...(explicit.includes("from") ? { from: wanted.from ?? {} } : withFrom(now.from)),
        },
        pending: { kind: "edit", fields: [...explicit] },
      };
    }
  }
  return { settings, desired: managedOf(settings.preferences) };
};

/** Undo a create that lost the epoch CAS: delete it with its new token (else retire it). */
export const dropCreated = async (ctx: Ctx, client: NostrPushClient, id: string): Promise<void> => {
  try {
    await client.remove(id);
    return;
  } catch {
    // Retired below; retryRetiredDeletes takes it down later.
  }
  for (const r of await ctx.store().listRecords()) {
    if (r.sub === id && !r.retired) {
      await ctx
        .store()
        .updateRecord(r.gateway, r.sub, r.to, (cur) =>
          cur && cur.token === r.token ? { ...cur, retired: true } : undefined,
        );
    }
  }
};

/** The fields an edit touches. */
const fieldsOf = (change: {
  categories?: unknown;
  dm?: unknown;
  from?: unknown;
}): (keyof ManagedSettings)[] => [
  ...(change.categories !== undefined ? (["categories"] as const) : []),
  ...(change.dm !== undefined ? (["dm"] as const) : []),
  ...(change.from !== undefined ? (["from"] as const) : []),
];

/** `enable` (GUIDE §4 order): nothing but the permission prompt and subscribe before the lock. */
export const enable = async (ctx: Ctx, input: EnableInput): Promise<Outcome<PushSettings>> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return fail("noAccount");
  }
  const support = ctx.platform.support();
  if (support !== "supported") {
    return fail("unsupported", { detail: support === "installRequired" ? support : "browser" });
  }
  const notification = ctx.platform.notification;
  if (!notification) {
    return fail("unsupported", { detail: "browser" });
  }
  // Captured before the prompt: a disable after the tap must win. Without a state read yet,
  // it is read first (it also tells which gateway the device uses).
  let awaited = false;
  let cached = ctx.cached();
  if (!cached) {
    cached = await ctx.read();
    awaited = true;
  }
  const startEpoch = epochOf(cached, account);
  let gw = ctx.gateway();
  if (!gw) {
    const loaded = await ensureGateway(ctx);
    if (isFail(loaded)) {
      return loaded;
    }
    gw = loaded;
    awaited = true;
  }
  if (awaited && notification.permission !== "granted") {
    // The prompt must follow the tap without network awaits: tap again.
    return fail("needsUserGesture", { detail: "gatewayLoaded" });
  }
  // Subscribing for another gateway's key would drop the browser subscription the device's
  // registrations use: refused before anything changes (and again under the lock). Read
  // before the prompt, so nothing but the prompt comes between the tap and subscribe.
  if (gatewayInUse(await ctx.records(), gw.api)) {
    return gatewayInUseOutcome();
  }
  if (ctx.presence(account) === "none") {
    return fail("signerUnavailable", { detail: "readOnlySigner" });
  }
  if (!ctx.presenceSettled()) {
    return fail("needsUserGesture", { detail: "signerNotReady" });
  }
  if (notification.permission === "denied") {
    return fail("permissionDenied");
  }
  if (notification.permission !== "granted") {
    let answer: string;
    try {
      answer = await notification.requestPermission();
    } catch (e) {
      return fail("needsUserGesture", { cause: e });
    }
    ctx.touch();
    if (answer === "denied") {
      return fail("permissionDenied");
    }
    if (answer !== "granted") {
      return fail("needsUserGesture");
    }
  }
  let pm: PushManagerLike;
  try {
    pm = await ctx.pushManager();
  } catch (e) {
    return fail("failed", { detail: "serviceWorker", cause: e });
  }
  let subscription: PushSubscriptionJson;
  try {
    ({ subscription } = await subscribeWithKey(pm, gw.key));
  } catch (e) {
    return subscribeFailure(e);
  }
  // Under the lock, so it never drops a subscription another enable's create is using.
  const undo = async () => {
    await unsubscribeIfUnused(ctx, pm);
  };
  const undoLocked = () => ctx.lock(undo);
  const signer = ctx.opSigner(account);
  // Any login UI happens here, never under the lock.
  const refused = signer ? await ctx.verifyAccount(account) : fail("signerUnavailable");
  if (!signer || refused) {
    await undoLocked();
    return refused as FailOutcome;
  }
  const loaded = gw;
  return ctx.lock(async () => {
    const s = await ctx.read();
    if (ctx.account() !== account) {
      await undo();
      return fail("accountMismatch");
    }
    if (epochOf(s, account) !== startEpoch) {
      await undo();
      return fail("cancelled");
    }
    const records = await ctx.records();
    if (gatewayInUse(records, loaded.api)) {
      await undo();
      return gatewayInUseOutcome();
    }
    if (ctx.gateway()?.origin !== loaded.origin) {
      // `setGateway` / `clearGateway` meanwhile: the user chose another gateway.
      await undo();
      return fail("cancelled", { detail: "gatewayChanged" });
    }
    if (!(await stillSubscribed(pm, subscription, loaded.key))) {
      // Another tab's disable dropped it meanwhile: no create without a new tap.
      return fail("needsUserGesture", { detail: "subscriptionGone" });
    }
    const a = s.accounts[account];
    const record = a?.enabled ? liveRecordOf(records, loaded.api, account, a.sub) : undefined;
    if (a && record) {
      // Already on (another tab, or a second tap).
      return alreadyOn(ctx, account, startEpoch, s, a, record, loaded, signer, subscription, input);
    }
    let fromToken = false;
    if (input.dm) {
      const b = consentBinding(input.dm);
      if (!b || b.account !== account || b.gateway !== loaded.origin || b.epoch !== startEpoch) {
        await undo();
        return stale();
      }
      fromToken = true;
    }
    const consent = fromToken || consentFor(a, loaded.origin);
    const wanted: ManagedSettings = {
      categories: advertisedOnly(
        input.categories ??
          a?.desired?.categories ??
          ctx.defaultCategories ??
          loaded.info.categories,
        loaded,
      ),
      dm: input.dm === undefined ? (a?.desired?.dm ?? false) : input.dm !== false,
      ...withFrom(input.from === undefined ? a?.desired?.from : checkFrom(input.from)),
    };
    const wire = wireOf(wanted, loaded, consent, false);
    const client = ctx.client(signer, loaded, account);
    // The private mute list goes in the create (one encrypt prompt) when opted in here.
    let privateMutes = await carryPrivateMutes(ctx, account, a, loaded, signer.nip44);
    const create = (pm?: string) =>
      client.create({
        subscription,
        vapidPublicKey: loaded.key,
        preferences: createPreferences(wire),
        ...(pm ? { privateMutes: pm } : {}),
      });
    let result: CreateResult;
    try {
      // A gateway refusing the list (`400`) does not stop push: created without it (stale).
      result = await create(privateMutes).catch((e) => {
        if (!privateMutes || !(e instanceof NostrPushError && e.status === 400)) {
          throw e;
        }
        privateMutes = undefined;
        return create();
      });
    } catch (e) {
      const out = classifyError(e);
      // A refusal drops the subscription; after a transient failure it is kept, so the retry
      // reuses the endpoint and its persisted create_id (a lost response is not a refusal).
      if (out.reason !== "retryLater") {
        await undo();
      }
      return out;
    }
    const explicit = fieldsOf(input);
    const adopted = await adoptCreate(client, result, wire.desired, explicit, loaded, consent);
    const committed = await ctx.commit(
      account,
      startEpoch,
      "enable",
      (cur) => {
        const { pending: _p, attention: _a, dmConsent, ...rest } = cur;
        return {
          ...rest,
          sub: adopted.settings.id,
          desired: adopted.desired,
          applied: appliedOf(adopted.settings),
          ...(adopted.pending ? { pending: adopted.pending } : {}),
          // A new subscription holds the carried list, or none when nothing is wanted.
          ...(result.created &&
          (privateMutes ||
            (cur.privateMutes?.digest === null && cur.privateMutes.gateway === loaded.origin))
            ? sentAfterCreate(cur.privateMutes, adopted.settings.id, loaded)
            : {}),
          ...(fromToken
            ? { dmConsent: { gateway: loaded.origin } }
            : dmConsent
              ? { dmConsent }
              : {}),
        };
      },
      () => ({
        gateway: loaded.origin,
        api: loaded.api,
        vapidPublicKey: loaded.key,
        endpoint: subscription.endpoint,
      }),
    );
    if (!committed) {
      // Disabled while the create was in flight: take it down again.
      await dropCreated(ctx, client, adopted.settings.id);
      await retryRetiredDeletes(ctx.store(), ctx.platform.fetch).catch(() => 0);
      await undo();
      return fail("cancelled");
    }
    return ok(pushSettingsOf(adopted.settings));
  });
};

/**
 * An explicit user edit under the lock. While off (or with no live record yet) only the
 * desired settings are stored; otherwise desired ← change first (pending until accepted),
 * then `modify` keeps the other preference members. `value` is `null` when nothing was sent.
 */
export const applyEdit = async (
  ctx: Ctx,
  account: string,
  epoch: number,
  s: ManagerState,
  change: { categories?: PublicCategory[]; dm?: false | DmConsent; from?: FromMap },
): Promise<Outcome<PushSettings | null>> => {
  const a = s.accounts[account];
  const gw = ctx.gateway();
  if (
    gw &&
    change.from &&
    Object.values(change.from).some((v) => !gw.info.fromValues.includes(v))
  ) {
    return fail("refused", { detail: "notOffered" });
  }
  const deviceGateway = gw?.origin ?? s.device.gateway;
  let consentGateway: string | undefined;
  if (change.dm) {
    const b = consentBinding(change.dm);
    if (!b || b.account !== account || b.gateway !== deviceGateway || b.epoch !== epoch) {
      return stale();
    }
    consentGateway = b.gateway;
  }
  // Only what the user touched changes; categories are never invented (design §5.4).
  const fields = fieldsOf(change);
  const known = a?.desired?.categories;
  const wanted: StoredDesired = {
    ...(change.categories !== undefined
      ? { categories: [...new Set(change.categories)] }
      : known
        ? { categories: [...known] }
        : {}),
    dm: change.dm === undefined ? (a?.desired?.dm ?? a?.applied?.dm ?? false) : change.dm !== false,
    ...(change.from ? { from: change.from } : a?.desired?.from ? { from: a.desired.from } : {}),
  };
  const withConsent = (cur: AccountState): AccountState => {
    if (consentGateway !== undefined) {
      return { ...cur, dmConsent: { gateway: consentGateway } };
    }
    if (change.dm === false) {
      const { dmConsent: _c, ...rest } = cur;
      return rest;
    }
    return cur;
  };
  if (!a?.enabled) {
    const stored = await ctx.commit(account, epoch, "offEdit", (cur) => ({
      ...withConsent(cur),
      desired: wanted,
    }));
    return stored ? ok(null) : fail("cancelled");
  }
  // Recorded first: if the PATCH fails, the change stays pending for the next edit or repair.
  const pendingFields = [...new Set([...(a.pending?.fields ?? []), ...fields])];
  const recorded = await ctx.commit(account, epoch, "enabled", (cur) => ({
    ...withConsent(cur),
    desired: wanted,
    pending: { kind: "edit", fields: pendingFields },
  }));
  if (!recorded) {
    return fail("cancelled");
  }
  const loaded = gw ?? (await ensureGateway(ctx));
  if (isFail(loaded)) {
    return loaded;
  }
  const records = await ctx.records();
  const live = liveRecordOf(records, loaded.api, account, a.sub);
  if (!live) {
    await ctx.commit(account, epoch, "enabled", (cur) => ({ ...cur, attention: "repair" }));
    return fail("needsRepair", { detail: "noRecord" });
  }
  const signer = ctx.opSigner(account);
  if (!signer) {
    return fail("signerUnavailable");
  }
  const consent = consentGateway !== undefined || consentFor(a, loaded.origin);
  let settings: Settings;
  try {
    settings = await ctx.client(signer, loaded, account).modify(live.sub, (cur) => {
      const merged = mergeFields(cur, wanted, pendingFields);
      return preferencesChange(
        cur,
        wireOf(merged, loaded, consent, cur.preferences.categories.includes("dm")),
      );
    });
  } catch (e) {
    return flagRepair(ctx, account, epoch, e);
  }
  const done = await ctx.commit(account, epoch, "enabled", (cur) => {
    const { pending: _done, ...rest } = cur;
    return {
      ...rest,
      sub: settings.id,
      desired: managedOf(settings.preferences),
      applied: appliedOf(settings),
    };
  });
  return done ? ok(pushSettingsOf(settings)) : fail("cancelled");
};

/**
 * `enable` for an account that is already on (another tab, or a second tap): the record
 * moves to a new browser subscription if there is one, and explicit input is a user edit.
 * Without input nothing is sent (no PATCH without an explicit edit).
 */
const alreadyOn = async (
  ctx: Ctx,
  account: string,
  epoch: number,
  s: ManagerState,
  a: AccountState,
  record: RoutingRecord,
  gw: LoadedGateway,
  signer: Nip07Signer,
  subscription: PushSubscriptionJson,
  input: EnableInput,
): Promise<Outcome<PushSettings>> => {
  const client = ctx.client(signer, gw, account);
  // Explicit input first: it is recorded (desired + pending (a)) before anything can fail.
  let edited: Outcome<PushSettings | null> | undefined;
  if (fieldsOf(input).length > 0) {
    const { from, ...rest } = input;
    edited = await applyEdit(ctx, account, epoch, s, {
      ...rest,
      ...(from !== undefined ? { from: checkFrom(from) } : {}),
    });
    if (!edited.ok) {
      return edited;
    }
  }
  if (record.endpointNeedsUpdate || needsMove(record, subscription.endpoint, gw.key)) {
    try {
      await client.replaceEndpoint(record.sub, subscription, { vapidPublicKey: gw.key });
    } catch (e) {
      if (!(e instanceof EndpointExistsError && e.removed)) {
        return flagRepair(ctx, account, epoch, e);
      }
    }
    await ctx.update((st) => ({
      ...st,
      device: { ...st.device, endpoint: subscription.endpoint },
    }));
  }
  if (edited?.ok) {
    return edited.value === null ? notEnabled() : ok(edited.value);
  }
  if (a.applied?.relays && a.applied.id === record.sub) {
    return ok(publicApplied(a.applied));
  }
  // Nothing known about it yet (a bootstrapped record): read it.
  let settings: Settings;
  try {
    settings = await client.read(record.sub);
  } catch (e) {
    return flagRepair(ctx, account, epoch, e);
  }
  await ctx.commit(account, epoch, "enabled", (cur) => ({
    ...cur,
    sub: settings.id,
    applied: appliedOf(settings),
    ...(cur.desired ? {} : { desired: managedOf(settings.preferences) }),
  }));
  return ok(pushSettingsOf(settings));
};

/** `setCategories` / `setDm`: under the lock, as an explicit edit. */
export const edit = (
  ctx: Ctx,
  change: { categories?: PublicCategory[]; dm?: false | DmConsent; from?: FromMap },
): Promise<Outcome<PushSettings | null>> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return Promise.resolve(fail("noAccount"));
  }
  const cached = ctx.cached();
  const startEpoch = cached ? epochOf(cached, account) : undefined;
  return ctx.lock(async () => {
    const s = await ctx.read();
    const epoch = startEpoch ?? epochOf(s, account);
    if (epochOf(s, account) !== epoch) {
      return fail("cancelled");
    }
    return applyEdit(ctx, account, epoch, s, change);
  });
};

/** `disable`: intent first (no lock), then retire, delete (bearer) and unsubscribe if unused. */
export const disable = async (
  ctx: Ctx,
  account: string,
): Promise<Outcome<{ pendingDeletes: number }>> => {
  // Bootstraps first: the intent must not be the first value under the key (it would hide
  // every other account's registrations).
  await ctx.read();
  const now = ctx.now();
  await ctx.update((s) => {
    const a = s.accounts[account];
    const next: AccountState = {
      enabled: false,
      epoch: (a?.epoch ?? 0) + 1,
      updatedAt: now,
      ...(a?.desired ? { desired: { ...a.desired, dm: false } } : {}),
    };
    return { ...s, accounts: { ...s.accounts, [account]: next } };
  });
  return ctx.lock(async () => {
    const store = ctx.store();
    for (const r of await store.listRecords()) {
      if (r.to === account && !r.retired) {
        await store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
          cur && !cur.retired ? { ...cur, retired: true } : undefined,
        );
      }
    }
    const pendingDeletes = await retryRetiredDeletes(store, ctx.platform.fetch);
    await unsubscribeIfUnused(ctx);
    await ctx.read();
    return ok({ pendingDeletes });
  });
};

/** The account's live record at the loaded gateway, for operations that need it to be on. */
const onRecord = async (
  ctx: Ctx,
): Promise<
  { account: string; s: ManagerState; gw: LoadedGateway; record: RoutingRecord } | FailOutcome
> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return fail("noAccount");
  }
  const s = await ctx.read();
  const a = s.accounts[account];
  if (!a?.enabled) {
    return notEnabled();
  }
  const gw = await ensureGateway(ctx);
  if (isFail(gw)) {
    return gw;
  }
  const record = liveRecordOf(await ctx.records(), gw.api, account, a.sub);
  if (!record) {
    await ctx.commit(account, epochOf(s, account), "enabled", (cur) => ({
      ...cur,
      attention: "repair",
    }));
    return fail("needsRepair", { detail: "noRecord" });
  }
  return { account, s, gw, record };
};

/** Bearer calls on the current record (never the signer). */
export const bearer = async (
  ctx: Ctx,
  call: (client: NostrPushClient, sub: string) => Promise<void>,
): Promise<Outcome> => {
  const on = await onRecord(ctx);
  if (isFail(on)) {
    return on;
  }
  try {
    await call(ctx.client(neverSigner(on.account), on.gw), on.record.sub);
    return ok(undefined);
  } catch (e) {
    return flagRepair(ctx, on.account, epochOf(on.s, on.account), e);
  }
};

export const sendTest = (ctx: Ctx): Promise<Outcome> =>
  bearer(ctx, (client, sub) => client.test(sub));

/**
 * `refresh`: NIP-98 read, then adopt the gateway's values except fields with an unaccepted
 * user edit (pending, design §5.4).
 */
export const refresh = async (ctx: Ctx, interactive: boolean): Promise<Outcome<PushSettings>> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return fail("noAccount");
  }
  if (!interactive && ctx.presence(account) !== "silent") {
    return fail("signerUnavailable", { detail: "notSilent", action: "none" });
  }
  const cached = ctx.cached() ?? (await ctx.read());
  const epoch = epochOf(cached, account);
  return ctx.lock(async () => {
    const on = await onRecord(ctx);
    if (isFail(on)) {
      return on;
    }
    if (epochOf(on.s, account) !== epoch) {
      return fail("cancelled");
    }
    const signer = ctx.opSigner(account);
    if (!signer) {
      return fail("signerUnavailable");
    }
    let settings: Settings;
    try {
      settings = await ctx.client(signer, on.gw, account).read(on.record.sub);
    } catch (e) {
      return flagRepair(ctx, account, epoch, e);
    }
    const done = await ctx.commit(account, epoch, "enabled", (cur) => {
      const gateway = managedOf(settings.preferences);
      const keep = new Set(cur.pending?.fields ?? []);
      const desired: ManagedSettings = {
        categories:
          keep.has("categories") && cur.desired?.categories
            ? cur.desired.categories
            : gateway.categories,
        dm: keep.has("dm") && cur.desired ? cur.desired.dm : gateway.dm,
        // A pending choice stays as chosen, `{}` ("all") included.
        ...(keep.has("from") && cur.desired
          ? { from: cur.desired.from ?? {} }
          : withFrom(gateway.from)),
      };
      return {
        ...cur,
        sub: settings.id,
        desired,
        applied: appliedOf(settings),
        // A dead push endpoint: repair resubscribes and moves the subscription.
        ...(settings.status === "gone" ? { attention: "repair" as const } : {}),
      };
    });
    return done ? ok(pushSettingsOf(settings)) : fail("cancelled");
  });
};

/** `withClient` (design §9.3): under the lock, the active account's bound client and a restricted commit. */
export const withClient = async <T>(
  ctx: Ctx,
  fn: (client: NostrPushClient, low: LowLevelContext) => Promise<T>,
): Promise<Outcome<T>> => {
  const account = ctx.account();
  if (typeof account !== "string") {
    return fail("noAccount");
  }
  const gw = await ensureGateway(ctx);
  if (isFail(gw)) {
    return gw;
  }
  const signer = ctx.boundSigner(account);
  if (!signer) {
    return fail("signerUnavailable");
  }
  const cached = ctx.cached() ?? (await ctx.read());
  const epoch = epochOf(cached, account);
  return ctx.lock(async () => {
    const low: LowLevelContext = {
      account,
      signer,
      commit: (next) =>
        ctx.commit(account, epoch, "enabled", (cur) => {
          const a = next.applied;
          // The relay sources approve tapped events: the given ones (a `Settings` from the
          // gateway), else the stored ones while the subscription is the same.
          const same = cur.applied?.id === a?.id ? cur.applied : undefined;
          const relays = a?.relays ?? same?.relays;
          return {
            ...cur,
            ...(next.sub !== undefined ? { sub: next.sub } : {}),
            ...(a !== undefined
              ? {
                  applied: {
                    categories: [...a.categories],
                    dm: a.dm,
                    id: a.id,
                    status: a.status,
                    expiresAt: a.expiresAt,
                    // Kept for the same subscription when not given, as the relay sources.
                    ...withFrom(a.from ?? same?.from),
                    // What the gateway holds, as known, for the same subscription.
                    ...(same?.lists ? { lists: same.lists } : {}),
                    ...(same?.publicMuteList !== undefined
                      ? { publicMuteList: same.publicMuteList }
                      : {}),
                    ...(same?.hasPrivateMutes !== undefined
                      ? { hasPrivateMutes: same.hasPrivateMutes }
                      : {}),
                    // A copy, as for categories (the app's object may be a reactive proxy).
                    ...(relays ? { relays: JSON.parse(JSON.stringify(relays)) as Relays } : {}),
                  },
                }
              : {}),
          };
        }),
    };
    try {
      return ok(await fn(ctx.client(signer, gw, account), low));
    } catch (e) {
      return classifyError(e);
    }
  });
};
