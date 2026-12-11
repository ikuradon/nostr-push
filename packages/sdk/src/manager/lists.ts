/**
 * List acceptance (design 259 §3–§7): the app gives the user's signed lists; the manager
 * checks them, keeps the newest per account and kind in memory for this page, and sends the
 * kinds the gateway uses and lacks with bearer `POST /lists` (never the signer, never a relay).
 */
import { KIND, LIST_KINDS, type NostrEvent, type StoredListRef } from "@nostr-push/protocol";
import { neverSigner } from "../binding.ts";
import { NostrPushError } from "../errors.ts";
import { classifyError, type FailOutcome, type Outcome, ok } from "../outcome.ts";
import { checkEvent, copyEvent, type Verifier } from "../verifier.ts";
import type { Ctx } from "./context.ts";
import type { LoadedGateway } from "./settings.ts";
import { type AccountState, epochOf, liveRecordOf } from "./state.ts";
import type { ListsState, ListUpload } from "./types.ts";

type Applied = NonNullable<AccountState["applied"]>;

/** Kept lists: account → kind → newest event given in this page. */
export type Kept = Map<string, Map<number, NostrEvent>>;

/** Whether `e` replaces `ref` (NIP-01 replaceable order: `created_at`, then the lower id). */
const newer = (e: NostrEvent, ref: StoredListRef | NostrEvent | undefined): boolean =>
  !ref || e.created_at > ref.created_at || (e.created_at === ref.created_at && e.id < ref.id);

/**
 * What the gateway holds for the account's current subscription, as far as known: from the
 * last Settings read, else from this subscription's uploads (`applied` of another one).
 */
export const heldOf = (a: AccountState): StoredListRef[] =>
  (a.applied?.id === a.sub && a.applied?.lists) || (a.lists?.sub === a.sub && a.lists?.held) || [];

/**
 * The list kinds the gateway uses for this account's preferences (design 259 §3). Without
 * `applied` (a record taken over, not read yet): the mute list, as the gateway's defaults.
 */
export const neededKinds = (a: AccountState, gw: LoadedGateway | undefined): number[] => {
  const p: Partial<Applied> = a.applied ?? {};
  const pendingFrom = a.pending?.fields.includes("from") ? a.desired?.from : undefined;
  const follows = [p.from, pendingFrom].some((f) => Object.values(f ?? {}).includes("follows"));
  return [
    ...(follows ? [KIND.contacts] : []),
    ...(p.publicMuteList !== false && (gw?.meta.preferences.mutes.length ?? 1) > 0
      ? [KIND.muteList]
      : []),
    ...(p.relays?.nip65_read ? [KIND.relayList] : []),
    ...(p.dm && p.relays?.dm_relays ? [KIND.dmRelayList] : []),
    ...(p.categories?.includes("zap") ? [KIND.metadata] : []),
  ];
};

/** `state.lists` of an enabled account. */
export const listsState = (
  a: AccountState,
  gw: LoadedGateway | undefined,
  encryptedMutes: boolean,
): ListsState => {
  const held = heldOf(a);
  return {
    held: held.map((r) => ({ kind: r.kind, id: r.id, createdAt: r.created_at })),
    missing: neededKinds(a, gw).filter((k) => !held.some((r) => r.kind === k)),
    last: a.lists && a.lists.sub === a.sub ? a.lists.last : null,
    encryptedMutes,
  };
};

/**
 * Checks lists as the app gives them: NIP-01 shape, recomputed id, `verify`, a list kind, and
 * one author. Returns copies; anything else throws `TypeError` (nothing is kept or sent).
 */
export const checkLists = async (verify: Verifier, lists: unknown[]): Promise<NostrEvent[]> => {
  const out: NostrEvent[] = [];
  for (const e of lists) {
    const list = e as NostrEvent;
    if (
      !(await checkEvent(verify, e)) ||
      !LIST_KINDS.includes(list.kind) ||
      list.pubkey !== (lists[0] as NostrEvent).pubkey
    ) {
      throw new TypeError(
        "updateLists takes signed lists (kinds 3, 10000, 10002, 10050, 0) of one account",
      );
    }
    out.push(copyEvent(list));
  }
  return out;
};

/** Keeps the newest of `lists` per account and kind. */
export const keep = (kept: Kept, lists: NostrEvent[]): void => {
  for (const e of lists) {
    const mine = kept.get(e.pubkey) ?? new Map<number, NostrEvent>();
    kept.set(e.pubkey, mine);
    if (newer(e, mine.get(e.kind))) {
      mine.set(e.kind, e);
    }
  }
};

/**
 * Sends the account's kept lists the gateway needs and lacks (bearer, its own record), then
 * records `held` and `last`. `null`: nothing to send (not enabled here, no live record at the
 * loaded device gateway, or nothing newer). A list still `413` alone is not sent again in this
 * page (`tooLarge`) and keeps the outcome `partial`.
 */
export const sendKept = async (
  ctx: Ctx,
  kept: Kept,
  tooLarge: Set<string>,
  account: string,
): Promise<Outcome<ListUpload> | null> => {
  const mine = kept.get(account);
  if (!mine) {
    return null;
  }
  const s = await ctx.read();
  const a = s.accounts[account];
  const gw = ctx.gateway();
  if (!a?.enabled || !gw || gw.origin !== s.device.gateway) {
    return null;
  }
  const record = liveRecordOf(await ctx.records(), gw.api, account, a.sub);
  if (!record || record.sub !== a.sub) {
    return null;
  }
  const held = heldOf(a);
  const due = neededKinds(a, gw)
    .map((k) => mine.get(k))
    .filter(
      (e): e is NostrEvent =>
        e !== undefined &&
        newer(
          e,
          held.find((r) => r.kind === e.kind),
        ),
    );
  if (due.length === 0) {
    return null;
  }
  const client = ctx.client(neverSigner(account), gw);
  const sent: NostrEvent[] = [];
  let error: unknown;
  const post = async (batch: NostrEvent[]): Promise<void> => {
    try {
      await client.updateLists(record.sub, batch);
      sent.push(...batch);
    } catch (e) {
      if (!(e instanceof NostrPushError && e.status === 413)) {
        error ??= e;
      } else if (batch.length > 1) {
        for (const one of batch) {
          await post([one]);
        }
      } else {
        tooLarge.add((batch[0] as NostrEvent).id);
      }
    }
  };
  const go = due.filter((e) => !tooLarge.has(e.id));
  if (go.length > 0) {
    await post(go);
  } else if (a.lists?.sub === a.sub && a.lists.last.detail === "tooLarge") {
    // Only lists too large are due, as the last attempt says already: nothing new to record.
    return null;
  }
  const failed: FailOutcome | undefined = error === undefined ? undefined : classifyError(error);
  const partial = due.some((e) => tooLarge.has(e.id));
  const last: ListUpload = {
    at: ctx.now(),
    outcome: failed?.reason ?? (partial ? "partial" : "ok"),
    ...(failed
      ? failed.detail
        ? { detail: failed.detail }
        : {}
      : partial
        ? { detail: "tooLarge" }
        : {}),
    sent: sent.map((e) => e.kind),
  };
  await ctx.commit(account, epochOf(s, account), "enabled", (cur) => {
    if (cur.sub !== record.sub) {
      // Another subscription meanwhile: its own upload follows.
      return cur;
    }
    // The gateway keeps the newest per kind: a sent list replaces an older one held (another
    // tab or a Settings read may have recorded a newer one meanwhile).
    const now = heldOf(cur);
    const refs = [
      ...now.filter((r) => !sent.some((e) => e.kind === r.kind && newer(e, r))),
      ...sent
        .filter((e) =>
          newer(
            e,
            now.find((r) => r.kind === e.kind),
          ),
        )
        .map((e) => ({ kind: e.kind, id: e.id, created_at: e.created_at })),
    ];
    // `applied` of this subscription holds them; else they stay beside `last` until a read.
    const own = cur.applied?.id === record.sub;
    return {
      ...cur,
      ...(own ? { applied: { ...(cur.applied as Applied), lists: refs } } : {}),
      lists: { sub: record.sub, last, ...(own ? {} : { held: refs }) },
      ...(failed?.reason === "needsRepair" ? { attention: "repair" as const } : {}),
    };
  });
  return failed ?? ok(last);
};
