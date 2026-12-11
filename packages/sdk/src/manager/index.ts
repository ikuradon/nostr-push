/**
 * `@nostr-push/sdk/manager`: the managed API. One `createNostrPush()` per page keeps the
 * device's registrations in step with the user's choice: state, persistence shared with the
 * Service Worker, cross-tab coordination, account binding, prompt-free upkeep and typed
 * outcomes. Nothing runs or listens until `start()`. Signatures are checked with `verifier`,
 * by default the built-in one (`@nostr-push/sdk/verify`); `@nostr-push/sdk/manager/core` is the
 * same API without it.
 */
import { verifyEvent } from "../verify.ts";
import { facade, Manager } from "./core.ts";
import type { NostrPush, NostrPushOptions } from "./types.ts";

export type { FailOutcome, FailReason, Outcome, OutcomeAction } from "../outcome.ts";
export { classifyError, safeSummary } from "../outcome.ts";
export type { Verifier } from "../verifier.ts";
export { DM_CONSENT_STATEMENTS, type DmConsent } from "./consent.ts";
export { PRIVATE_MUTES_STATEMENTS } from "./private-mutes.ts";
export { isPublicCategory, PUBLIC_CATEGORIES } from "./state.ts";
export type * from "./types.ts";

/**
 * Creates the manager. Throws `TypeError` for a `verifier` that is not a function, a store
 * without `updateValue`, a bad `gateway`, `signTimeoutMs` or `defaultCategories`.
 */
export const createNostrPush = (opts: NostrPushOptions = {}): NostrPush =>
  facade(new Manager({ ...opts, verifier: opts.verifier ?? verifyEvent }));
