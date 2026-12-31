/**
 * `@nostr-push/sdk/nip9a`: the managed API for apps whose users' relays can call the push server
 * themselves (NIP-9A). An entry of its own, so that no other bundle grows. Off unless `nip9a` is
 * `true`: without it this is `@nostr-push/sdk/manager/core`, with the same requests, prompts and
 * state.
 */
import { facade, Manager } from "../manager/core.ts";
import { withCoreOptions } from "../manager/sources.ts";
import type { NostrPush, NostrPushCoreOptions } from "../manager/types.ts";
import type { Outcome } from "../outcome.ts";
import { Nip9aManager } from "./managed.ts";
import type { Nip9aPush, Nip9aPushOptions } from "./types.ts";

export { DM_CONSENT_STATEMENTS, type DmConsent } from "../manager/consent.ts";
export { optInCategories } from "../manager/opt-in.ts";
export { PRIVATE_MUTES_STATEMENTS } from "../manager/private-mutes.ts";
export { isPublicCategory, PUBLIC_CATEGORIES } from "../manager/state.ts";
export type * from "../manager/types.ts";
export { type AuthorsBody, type OptInCategory, updateAuthors } from "../opt-in.ts";
export type { FailOutcome, FailReason, Outcome, OutcomeAction } from "../outcome.ts";
export { classifyError, safeSummary } from "../outcome.ts";
export type { Verifier } from "../verifier.ts";
export { NIP9A_STATEMENTS } from "./statements.ts";
export { nip9aSwitch } from "./switch.ts";
export type * from "./types.ts";

/** The managed API around `m`, with `opts`' hooks. Internal: the testing kit uses it too. */
export const withNip9a = (m: Manager, opts: Nip9aPushOptions): Nip9aPush => {
  const { publish, confirmSignatures, readBack } = opts;
  if (
    typeof publish !== "function" ||
    typeof confirmSignatures !== "function" ||
    (readBack !== undefined && typeof readBack !== "function")
  ) {
    throw new TypeError("nip9a needs publish and confirmSignatures (and takes readBack)");
  }
  const n = new Nip9aManager(m, opts, opts.log);
  const base = facade(m);
  /** The relays follow an edit; its own outcome does not wait for them. */
  const followed = async <T extends Outcome<unknown>>(edit: Promise<T>): Promise<T> => {
    const out = await edit;
    if (out.ok) {
      void n.sync().catch(() => undefined);
    }
    return out;
  };
  return Object.freeze({
    ...base,
    get state() {
      return n.getSnapshot();
    },
    getSnapshot: n.getSnapshot,
    subscribe: n.subscribe,
    start: () => n.start(),
    enable: (input) => followed(base.enable(input)),
    setCategories: (categories) => followed(base.setCategories(categories)),
    setDm: (dm) => followed(base.setDm(dm)),
    repair: () => followed(base.repair()),
    disable: async (o) => {
      const account = o?.account ?? m.account();
      const out = await base.disable(o);
      if (typeof account === "string") {
        await n.ended(account).catch(() => undefined);
      }
      return out;
    },
    connectRelays: () => n.connect("connect"),
    disconnectRelays: () => n.disconnect(),
    dispose: () => n.dispose(),
  } satisfies Nip9aPush);
};

/**
 * Creates the manager. Throws `TypeError` as `@nostr-push/sdk/manager/core` does, and with
 * `nip9a: true` without `publish` or `confirmSignatures`.
 */
export function createNostrPush(opts: Nip9aPushOptions): Nip9aPush;
export function createNostrPush(opts: NostrPushCoreOptions & { nip9a?: false }): NostrPush;
export function createNostrPush(
  opts: Nip9aPushOptions | (NostrPushCoreOptions & { nip9a?: false }),
): NostrPush {
  const m = withCoreOptions(new Manager(opts), opts);
  return opts.nip9a === true ? withNip9a(m, opts) : facade(m);
}
