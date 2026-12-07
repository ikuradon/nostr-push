import type { ErrorBody } from "@nostr-push/protocol";

/** A non-2xx gateway answer. Branch on `code` (the NIP's `error`) and otherwise on `status`. */
export class NostrPushError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: ErrorBody | undefined;
  /** Seconds from `Retry-After`, if present. */
  readonly retryAfter: number | undefined;

  constructor(status: number, body: ErrorBody | undefined, retryAfter?: number) {
    super(`gateway answered ${status}${body?.error ? ` ${body.error}` : ""}`);
    this.name = "NostrPushError";
    this.status = status;
    this.code = body?.error;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

/** Raised before talking to a gateway whose wire version this SDK does not implement. */
export class UnsupportedGatewayError extends Error {
  constructor(version: unknown) {
    super(`gateway wire version ${String(version)} is not supported`);
    this.name = "UnsupportedGatewayError";
  }
}
