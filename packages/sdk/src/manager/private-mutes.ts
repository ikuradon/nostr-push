/**
 * Private mutes (design 263 §5): the app gives the decrypted tags of the user's kind 10000; the
 * manager keeps the valid `p` tags in memory for this page, encrypts them to the gateway
 * `pubkey` with the signer's `nip44.encrypt` and PATCHes them. Only a salted digest of the list
 * is persisted, never the list.
 */
import { type Nip07Signer, randomId, sha256Hex } from "@nostr-push/protocol";
import { fail, type Outcome, ok } from "../outcome.ts";
import { privateList } from "../private-list.ts";
import type { Ctx } from "./context.ts";
import { ensureGateway, flagRepair, isFail } from "./lifecycle.ts";
import { appliedOf, type LoadedGateway, pushSettingsOf } from "./settings.ts";
import { type AccountState, epochOf, liveRecordOf, type PrivateMutesRecord } from "./state.ts";
import type { PrivateMutesState, PushSettings } from "./types.ts";

export { privateList };

/**
 * What the app shows (in its own words and language) before `setPrivateMutes(tags, ack)`;
 * ids are stable, the English texts are defaults.
 */
export const PRIVATE_MUTES_STATEMENTS: readonly {
  id: "operatorReads" | "onlyPubkeys";
  en: string;
}[] = [
  {
    id: "operatorReads",
    en: "The push server's operator can read the accounts you mute privately: they are encrypted to the server so it can filter your notifications.",
  },
  {
    id: "onlyPubkeys",
    en: "Only muted accounts are sent; muted words and threads stay on your device.",
  },
];

/** The digest of a list (`null`: empty). */
const digestOf = (salt: string, json: string): string | null =>
  json === "[]" ? null : sha256Hex(salt + json);

/** Whether the gateway holds the wanted list for the account's subscription, as known. */
const upToDate = (a: AccountState, gw: LoadedGateway | undefined): boolean => {
  const r = a.privateMutes;
  const sent = r?.sent;
  const want = r?.digest !== null;
  return (
    sent !== undefined &&
    sent.sub === a.sub &&
    sent.digest === r?.digest &&
    (!gw || sent.pubkey === gw.meta.pubkey) &&
    (a.applied?.id !== a.sub || (a.applied?.hasPrivateMutes ?? want) === want)
  );
};

/** `state.privateMutes` of an enabled account. */
export const privateMutesState = (
  a: AccountState,
  gw: LoadedGateway | undefined,
): PrivateMutesState => {
  const r = a.privateMutes;
  const on = r?.gateway !== undefined && (!gw || r.gateway === gw.origin);
  return {
    on,
    held: a.applied?.hasPrivateMutes === true,
    stale: on && !upToDate(a, gw),
    clearing: r?.clearing !== undefined,
  };
};

/**
 * The encrypted list for a create of `account` at `gw`, when it is opted in there and this
 * page holds the wanted list; `undefined` otherwise, also when the signer refuses (the create
 * goes ahead and `stale` shows the gap).
 */
export const carryPrivateMutes = async (
  ctx: Ctx,
  account: string,
  a: AccountState | undefined,
  gw: LoadedGateway,
  nip44: Nip07Signer["nip44"],
): Promise<string | undefined> => {
  const r = a?.privateMutes;
  const json = ctx.privateLists.get(account);
  if (
    !r ||
    !nip44 ||
    r.gateway !== gw.origin ||
    !gw.info.privateMutes ||
    r.digest === null ||
    json === undefined ||
    digestOf(r.salt, json) !== r.digest
  ) {
    return undefined;
  }
  // Called as a method; a synchronous throw counts as a refusal too.
  return Promise.resolve()
    .then(() => nip44.encrypt(gw.meta.pubkey, json))
    .catch(() => undefined);
};

/** `sent` after a create that carried the wanted list (`payload`) and made a new subscription. */
export const sentAfterCreate = (
  r: PrivateMutesRecord | undefined,
  sub: string,
  gw: LoadedGateway,
): { privateMutes?: PrivateMutesRecord } =>
  r ? { privateMutes: { ...r, sent: { sub, pubkey: gw.meta.pubkey, digest: r.digest } } } : {};

/**
 * Brings the gateway in line with the account's record, under the lock: a clear not confirmed
 * yet, else the wanted list when the gateway lacks it and this page holds it (digest equal,
 * so another tab's newer choice is never overwritten). `ok(null)`: nothing to send.
 */
export const syncPrivateMutes = async (
  ctx: Ctx,
  account: string,
  epoch: number,
): Promise<Outcome<PushSettings | null>> => {
  const s = await ctx.read();
  const a = s.accounts[account];
  const r = a?.privateMutes;
  if (!a?.enabled || !r || epochOf(s, account) !== epoch) {
    return ok(null);
  }
  const gw = await ensureGateway(ctx);
  if (isFail(gw)) {
    return gw;
  }
  const json = ctx.privateLists.get(account);
  const clearing = r.clearing !== undefined;
  if (
    !clearing &&
    !(
      r.gateway === gw.origin &&
      gw.info.privateMutes &&
      !upToDate(a, gw) &&
      json !== undefined &&
      digestOf(r.salt, json) === r.digest
    )
  ) {
    return ok(null);
  }
  const live = liveRecordOf(await ctx.records(), gw.api, account, a.sub);
  if (!live) {
    await ctx.commit(account, epoch, "enabled", (cur) => ({ ...cur, attention: "repair" }));
    return fail("needsRepair", { detail: "noRecord" });
  }
  const signer = ctx.opSigner(account);
  if (!signer) {
    return fail("signerUnavailable");
  }
  const nip44 = signer.nip44;
  if (!clearing && r.digest !== null && !nip44) {
    return fail("signerUnavailable", { detail: "noNip44" });
  }
  let settings: Awaited<ReturnType<ReturnType<Ctx["client"]>["modify"]>>;
  try {
    const payload =
      clearing || r.digest === null
        ? null
        : await (nip44 as NonNullable<typeof nip44>).encrypt(gw.meta.pubkey, json as string);
    settings = await ctx
      .client(signer, gw, account)
      .modify(live.sub, () => ({ private_mutes: payload }));
  } catch (e) {
    return flagRepair(ctx, account, epoch, e);
  }
  const done = await ctx.commit(account, epoch, "enabled", (cur) => {
    const { clearing: _c, ...pm } = cur.privateMutes ?? r;
    return {
      ...cur,
      sub: settings.id,
      applied: appliedOf(settings),
      privateMutes: clearing
        ? pm
        : { ...pm, sent: { sub: settings.id, pubkey: gw.meta.pubkey, digest: r.digest } },
    };
  });
  return done ? ok(pushSettingsOf(settings)) : fail("cancelled");
};

/**
 * `setPrivateMutes` under the lock (design 263 §5.3): `json` is the list from `privateList`,
 * `null` turns private mutes off.
 */
export const setPrivateMutes = (
  ctx: Ctx,
  json: string | null,
  ack: boolean,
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
    const a = s.accounts[account];
    const r = a?.privateMutes;
    const mode = a?.enabled ? "enabled" : "offEdit";
    const salt = r?.salt ?? randomId(128);
    let next: PrivateMutesRecord;
    if (json === null) {
      ctx.privateLists.delete(account);
      // Off at once; the clear is kept until the gateway confirms it (B2).
      const clear = a?.enabled && (r?.clearing || r?.gateway || a.applied?.hasPrivateMutes);
      next = { salt, digest: null, ...(clear ? { clearing: a.sub as string } : {}) };
    } else {
      const gw = await ensureGateway(ctx);
      if (isFail(gw)) {
        return gw;
      }
      if (!gw.info.privateMutes) {
        return fail("refused", { detail: "notOffered" });
      }
      if (!ack && r?.gateway !== gw.origin) {
        return fail("refused", { detail: "notOptedIn" });
      }
      // The NIP-44 plaintext limit.
      if (new TextEncoder().encode(json).length > 65535) {
        return fail("refused", { detail: "tooLarge" });
      }
      ctx.privateLists.set(account, json);
      const digest = digestOf(salt, json);
      // Opting in again drops a pending clear: it must not wipe the new list. `sent` stays only
      // for the same list: once another one is sent, the gateway's list is known only from
      // the answer (a lost one leaves it unknown, so the next call sends again).
      next = {
        ...(r?.sent?.digest === digest ? { sent: r.sent } : {}),
        gateway: gw.origin,
        salt,
        digest,
      };
    }
    if (!(await ctx.commit(account, epoch, mode, (cur) => ({ ...cur, privateMutes: next })))) {
      return fail("cancelled");
    }
    return a?.enabled ? syncPrivateMutes(ctx, account, epoch) : ok(null);
  });
};
