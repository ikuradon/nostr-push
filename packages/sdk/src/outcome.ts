/**
 * Typed outcomes: what went wrong and what the UI can offer, without parsing error messages.
 * `classifyError` also works with the errors of `NostrPushClient`.
 */
import { ERROR_CODES } from "@nostr-push/protocol";
import {
  EndpointExistsError,
  NeedsSignerError,
  NostrPushError,
  SignerMismatchError,
  SignerUnavailableError,
  UnsupportedGatewayError,
} from "./errors.ts";

export type FailReason =
  | "unsupported"
  | "gatewayUnsupported"
  | "needsUserGesture"
  | "permissionDenied"
  | "noAccount"
  | "accountMismatch"
  | "signerUnavailable"
  | "needsRepair"
  | "cancelled"
  | "retryLater"
  | "refused"
  | "failed";

/** What the UI can offer. `deleteStale`: the account's subscription limit is reached. */
export type OutcomeAction =
  | "retry"
  | "tap"
  | "repair"
  | "login"
  | "openSettings"
  | "deleteStale"
  | "none";

export interface FailOutcome {
  ok: false;
  reason: FailReason;
  action: OutcomeAction;
  /** Seconds, from `Retry-After`. */
  retryAfter?: number;
  /** A short sub-code set by the SDK. */
  detail?: string;
  /** HTTP status and NIP error code of a gateway answer (never the gateway's free text). */
  gateway?: { status: number; code?: string };
  /** For debugging. May contain gateway or signer text: do not log or show it. */
  cause?: unknown;
}

export type Outcome<T = void> = { ok: true; value: T } | FailOutcome;

export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });

const DEFAULT_ACTIONS: Record<FailReason, OutcomeAction> = {
  unsupported: "none",
  gatewayUnsupported: "none",
  needsUserGesture: "tap",
  permissionDenied: "openSettings",
  noAccount: "login",
  accountMismatch: "login",
  signerUnavailable: "login",
  needsRepair: "repair",
  cancelled: "none",
  retryLater: "retry",
  refused: "none",
  failed: "retry",
};

export const fail = (
  reason: FailReason,
  extra: Partial<Omit<FailOutcome, "ok" | "reason">> = {},
): FailOutcome => ({ ok: false, reason, action: DEFAULT_ACTIONS[reason], ...extra });

/** The origin does not serve nostr-push gateway metadata. */
export const notAGateway = (cause: unknown): FailOutcome =>
  fail("refused", { detail: "notAGateway", cause });

const isErrorCode = (code: unknown): code is string =>
  (ERROR_CODES as readonly unknown[]).includes(code);

/** By NIP error code, and otherwise by status. */
const classifyGateway = (e: NostrPushError): FailOutcome => {
  const { status, code, retryAfter } = e;
  const base = {
    gateway: { status, ...(isErrorCode(code) ? { code } : {}) },
    cause: e,
  };
  const later = (detail?: string): FailOutcome =>
    fail("retryLater", {
      ...base,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  if (e instanceof EndpointExistsError) {
    return fail("needsRepair", base);
  }
  switch (status) {
    case 400:
    case 402:
    case 403:
    case 413:
    case 422:
      return fail("refused", base);
    case 401:
      return code === "invalid_token" || code === "origin_change_requires_nip98"
        ? fail("needsRepair", base)
        : later("auth");
    case 404:
      return fail("needsRepair", base);
    case 409:
      if (code === "gone" || code === "endpoint_exists") {
        return fail("needsRepair", base);
      }
      return code === "generation" ? later() : fail("failed", base);
    case 429:
      return code === "limit" ? fail("refused", { ...base, action: "deleteStale" }) : later();
    default:
      return status >= 500 && status <= 599 ? later() : fail("failed", base);
  }
};

const nameOf = (e: unknown): unknown =>
  typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined;

/**
 * Maps any error to an outcome, keeping it as `cause`. A plain `TypeError` counts as a network
 * failure only because that is what `fetch` throws: do not pass programming errors in.
 */
export const classifyError = (e: unknown): FailOutcome => {
  if (e instanceof UnsupportedGatewayError) {
    // No `version`: the answer was not gateway metadata (a website, a typo).
    return e.version === undefined ? notAGateway(e) : fail("gatewayUnsupported", { cause: e });
  }
  if (e instanceof SignerMismatchError) {
    return fail("accountMismatch", { cause: e });
  }
  if (e instanceof NeedsSignerError) {
    return fail("needsRepair", { cause: e });
  }
  if (e instanceof SignerUnavailableError) {
    return fail("signerUnavailable", { cause: e, ...(e.detail && { detail: e.detail }) });
  }
  if (e instanceof NostrPushError) {
    return classifyGateway(e);
  }
  const name = nameOf(e);
  if (name === "TimeoutError") {
    return fail("retryLater", { detail: "timeout", cause: e });
  }
  if (name === "AbortError") {
    return fail("cancelled", { cause: e });
  }
  if (name === "NetworkError" || name === "TypeError") {
    return fail("retryLater", { detail: "network", cause: e });
  }
  if (name === "NotAllowedError") {
    return fail("needsUserGesture", { cause: e });
  }
  return fail("failed", { cause: e });
};

/**
 * The SDK's own `detail` sub-codes. `safeSummary` prints a `detail` only when it is one of
 * these, so text an app or a caller put there never reaches a log.
 */
export const OUTCOME_DETAILS = [
  // classifyError
  "auth",
  "timeout",
  "network",
  // unsupported
  "browser",
  "installRequired",
  // refused
  "gatewayInUse",
  "notEnabled",
  "noGateway",
  "invalidGateway",
  "notAGateway",
  "notOffered",
  "notOptedIn",
  "tooLarge",
  "noNip44",
  // signer
  "readOnlySigner",
  "notSilent",
  "verifierTimeout",
  // cancelled
  "staleConsent",
  "gatewayChanged",
  // needsUserGesture
  "gatewayLoaded",
  "signerNotReady",
  "subscriptionGone",
  "resubscribe",
  // failed
  "serviceWorker",
  "pushService",
  // needsRepair
  "noRecord",
] as const;

export type OutcomeDetail = (typeof OUTCOME_DETAILS)[number];

const isOwnDetail = (d: unknown): d is OutcomeDetail =>
  (OUTCOME_DETAILS as readonly unknown[]).includes(d);

/**
 * A log-safe one-liner such as `refused gateway 429 limit` or `retryLater timeout`: never
 * error messages, bodies, tokens or endpoints; `detail` only if it is in `OUTCOME_DETAILS`.
 */
export const safeSummary = (o: FailOutcome): string => {
  const parts: string[] = [o.reason];
  const code = o.gateway?.code;
  if (o.gateway) {
    parts.push("gateway", String(Number(o.gateway.status)));
    if (isErrorCode(code)) {
      parts.push(code);
    }
  }
  if (isOwnDetail(o.detail) && o.detail !== code) {
    parts.push(o.detail);
  }
  return parts.join(" ");
};
