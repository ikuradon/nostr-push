/**
 * `@nostr-push/sdk/manager/core`: the managed API without a built-in signature check. The app
 * passes its own `verifier` (its Nostr library's, or `verifyEvent` from
 * `@nostr-push/sdk/verify`), so the bundle carries no curve code of its own. It also takes
 * `relaySources` and `optIn`. Everything else is the same as `@nostr-push/sdk/manager`.
 */
import { facade, Manager } from "./core.ts";
import { withCoreOptions } from "./sources.ts";
import type { NostrPush, NostrPushCoreOptions } from "./types.ts";

export { type AuthorsBody, type OptInCategory, updateAuthors } from "../opt-in.ts";
export type { FailOutcome, FailReason, Outcome, OutcomeAction } from "../outcome.ts";
export { classifyError, safeSummary } from "../outcome.ts";
export type { Verifier } from "../verifier.ts";
export { DM_CONSENT_STATEMENTS, type DmConsent } from "./consent.ts";
export { optInCategories } from "./opt-in.ts";
export { PRIVATE_MUTES_STATEMENTS } from "./private-mutes.ts";
export { isPublicCategory, PUBLIC_CATEGORIES } from "./state.ts";
export type * from "./types.ts";

/**
 * Creates the manager. Throws `TypeError` without a `verifier`, for a store without
 * `updateValue`, a bad `gateway`, `signTimeoutMs` or `defaultCategories`.
 */
export const createNostrPush = (opts: NostrPushCoreOptions): NostrPush =>
  facade(withCoreOptions(new Manager(opts), opts));
