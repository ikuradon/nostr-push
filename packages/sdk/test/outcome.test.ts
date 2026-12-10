import type { ErrorBody } from "@nostr-push/protocol";
import { describe, expect, it } from "vitest";
import {
  classifyError,
  EndpointExistsError,
  type FailOutcome,
  type FailReason,
  fail,
  NeedsSignerError,
  NostrPushError,
  OUTCOME_DETAILS,
  type OutcomeAction,
  ok,
  SignerMismatchError,
  SignerUnavailableError,
  safeSummary,
  UnsupportedGatewayError,
} from "../src/index.ts";

const gatewayError = (status: number, error?: string, retryAfter?: number) =>
  new NostrPushError(
    status,
    error === undefined ? undefined : ({ error } as ErrorBody),
    retryAfter,
  );

describe("ok and fail", () => {
  it("wraps a value", () => {
    expect(ok(1)).toEqual({ ok: true, value: 1 });
  });

  it.each<[FailReason, OutcomeAction]>([
    ["unsupported", "none"],
    ["gatewayUnsupported", "none"],
    ["needsUserGesture", "tap"],
    ["permissionDenied", "openSettings"],
    ["noAccount", "login"],
    ["accountMismatch", "login"],
    ["signerUnavailable", "login"],
    ["needsRepair", "repair"],
    ["cancelled", "none"],
    ["retryLater", "retry"],
    ["refused", "none"],
    ["failed", "retry"],
  ])("fills the action of %s", (reason, action) => {
    expect(fail(reason)).toEqual({ ok: false, reason, action });
  });

  it("lets extra override the action", () => {
    expect(fail("refused", { action: "openSettings", detail: "gatewayInUse" })).toEqual({
      ok: false,
      reason: "refused",
      action: "openSettings",
      detail: "gatewayInUse",
    });
  });
});

type Expected = Omit<FailOutcome, "ok" | "cause">;
const gw = (
  status: number,
  code: string | undefined,
  reason: FailReason,
  action: OutcomeAction,
  summary: string,
  extra: Partial<Expected> = {},
): [string, unknown, Expected, string] => [
  `gateway ${status} ${code ?? "(no code)"}`,
  gatewayError(status, code, extra.retryAfter),
  { reason, action, gateway: { status, ...(code ? { code } : {}) }, ...extra },
  summary,
];
const other = (
  title: string,
  error: unknown,
  reason: FailReason,
  action: OutcomeAction,
  detail?: string,
): [string, unknown, Expected, string] => [
  title,
  error,
  { reason, action, ...(detail ? { detail } : {}) },
  detail ? `${reason} ${detail}` : reason,
];

const TABLE: [string, unknown, Expected, string][] = [
  other("UnsupportedGatewayError", new UnsupportedGatewayError("2"), "gatewayUnsupported", "none"),
  other(
    "UnsupportedGatewayError without a version (not gateway metadata)",
    new UnsupportedGatewayError(undefined),
    "refused",
    "none",
    "notAGateway",
  ),
  other("SignerMismatchError", new SignerMismatchError("a", "b"), "accountMismatch", "login"),
  other("NeedsSignerError", new NeedsSignerError(), "needsRepair", "repair"),
  other("SignerUnavailableError", new SignerUnavailableError("no"), "signerUnavailable", "login"),
  [
    "EndpointExistsError",
    new EndpointExistsError(gatewayError(409, "endpoint_exists"), false),
    { reason: "needsRepair", action: "repair", gateway: { status: 409, code: "endpoint_exists" } },
    "needsRepair gateway 409 endpoint_exists",
  ],
  gw(400, "preference", "refused", "none", "refused gateway 400 preference"),
  gw(400, "too_many", "refused", "none", "refused gateway 400 too_many"),
  gw(400, undefined, "refused", "none", "refused gateway 400"),
  gw(401, "auth", "retryLater", "retry", "retryLater gateway 401 auth", { detail: "auth" }),
  gw(401, undefined, "retryLater", "retry", "retryLater gateway 401 auth", { detail: "auth" }),
  gw(401, "invalid_token", "needsRepair", "repair", "needsRepair gateway 401 invalid_token"),
  gw(
    401,
    "origin_change_requires_nip98",
    "needsRepair",
    "repair",
    "needsRepair gateway 401 origin_change_requires_nip98",
  ),
  gw(402, "payment", "refused", "none", "refused gateway 402 payment"),
  gw(403, "closed", "refused", "none", "refused gateway 403 closed"),
  gw(404, "not_found", "needsRepair", "repair", "needsRepair gateway 404 not_found"),
  gw(409, "gone", "needsRepair", "repair", "needsRepair gateway 409 gone"),
  gw(409, "endpoint_exists", "needsRepair", "repair", "needsRepair gateway 409 endpoint_exists"),
  gw(409, "generation", "retryLater", "retry", "retryLater gateway 409 generation"),
  gw(409, undefined, "failed", "retry", "failed gateway 409"),
  gw(413, "too_large", "refused", "none", "refused gateway 413 too_large"),
  gw(422, "endpoint", "refused", "none", "refused gateway 422 endpoint"),
  gw(429, "limit", "refused", "deleteStale", "refused gateway 429 limit"),
  gw(429, "rate", "retryLater", "retry", "retryLater gateway 429 rate", { retryAfter: 30 }),
  gw(429, undefined, "retryLater", "retry", "retryLater gateway 429", { retryAfter: 5 }),
  gw(500, undefined, "retryLater", "retry", "retryLater gateway 500"),
  gw(
    503,
    "bridge_unavailable",
    "retryLater",
    "retry",
    "retryLater gateway 503 bridge_unavailable",
    {
      retryAfter: 60,
    },
  ),
  gw(418, undefined, "failed", "retry", "failed gateway 418"),
  other(
    "TimeoutError",
    new DOMException("request timed out", "TimeoutError"),
    "retryLater",
    "retry",
    "timeout",
  ),
  other("AbortError", new DOMException("aborted", "AbortError"), "cancelled", "none"),
  other(
    "NetworkError",
    new DOMException("offline", "NetworkError"),
    "retryLater",
    "retry",
    "network",
  ),
  other("TypeError from fetch", new TypeError("Failed to fetch"), "retryLater", "retry", "network"),
  other("NotAllowedError", new DOMException("no", "NotAllowedError"), "needsUserGesture", "tap"),
  other("another error", new Error("boom"), "failed", "retry"),
  other("a string", "boom", "failed", "retry"),
  other("undefined", undefined, "failed", "retry"),
];

describe("classifyError", () => {
  it.each(TABLE)("%s", (_title, error, expected, summary) => {
    const outcome = classifyError(error);
    expect(outcome).toStrictEqual({ ok: false, cause: error, ...expected });
    expect(safeSummary(outcome)).toBe(summary);
  });

  it("a full gateway (reference gateway: 503 capacity) is try later, not deleteStale", () => {
    const outcome = classifyError(gatewayError(503, "capacity", 3600));
    expect(outcome).toMatchObject({
      reason: "retryLater",
      action: "retry",
      retryAfter: 3600,
      gateway: { status: 503 },
    });
  });

  it("never passes on a code outside the NIP's, nor the gateway's text", () => {
    const secret = "token abc at https://push.example.com/e/1";
    const outcome = classifyError(
      new NostrPushError(400, { error: secret, message: secret } as unknown as ErrorBody),
    );
    expect(outcome.gateway).toStrictEqual({ status: 400 });
    expect(safeSummary(outcome)).toBe("refused gateway 400");
  });
});

describe("safeSummary", () => {
  it("leaves out error text and a detail that is not a short code", () => {
    expect(
      safeSummary(
        fail("failed", {
          detail: "https://push.example.com/e/1",
          gateway: { status: 400, code: "secret text" },
          cause: new Error("secret"),
        }),
      ),
    ).toBe("failed gateway 400");
    expect(safeSummary(fail("refused", { detail: "gatewayInUse" }))).toBe("refused gatewayInUse");
  });

  it("prints only the SDK's own detail codes", () => {
    // A short token that is not one of the SDK's codes (set by a caller) never reaches a log.
    expect(safeSummary(fail("failed", { detail: "alice" }))).toBe("failed");
    expect(safeSummary(fail("failed", { detail: "npub1secret" }))).toBe("failed");
    for (const d of OUTCOME_DETAILS) {
      expect(safeSummary(fail("failed", { detail: d }))).toBe(`failed ${d}`);
    }
  });
});
