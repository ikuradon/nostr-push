/**
 * `@nostr-push/sdk/manager`: the managed API. One `createNostrPush()` per page keeps the
 * device's registrations in step with the user's choice: state, persistence shared with the
 * Service Worker, cross-tab coordination, account binding, prompt-free upkeep and typed
 * outcomes. Nothing runs or listens until `start()`.
 */
import { facade, Manager } from "./core.ts";
import type { NostrPush, NostrPushOptions } from "./types.ts";

export type { FailOutcome, FailReason, Outcome, OutcomeAction } from "../outcome.ts";
export { classifyError, safeSummary } from "../outcome.ts";
export { DM_CONSENT_STATEMENTS, type DmConsent } from "./consent.ts";
export type * from "./types.ts";

/**
 * Creates the manager. Throws `TypeError` for a store without `updateValue`, a bad
 * `gateway`, `signTimeoutMs` or `defaultCategories`.
 */
export const createNostrPush = (opts: NostrPushOptions = {}): NostrPush =>
  facade(new Manager(opts));
