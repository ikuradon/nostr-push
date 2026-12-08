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
  /** The `version` the metadata gave; `undefined` when the answer was not gateway metadata. */
  readonly version: unknown;

  constructor(version: unknown) {
    super(`gateway wire version ${String(version)} is not supported`);
    this.name = "UnsupportedGatewayError";
    this.version = version;
  }
}

/**
 * `409 endpoint_exists` from `replaceEndpoint`: the account already has the new endpoint under
 * another subscription (`existingId`), so the one being replaced is stale. `removed` tells
 * whether the SDK dropped it: it does so only when this device holds a current record of
 * `existingId` and that subscription accepted the same endpoint with its own token (so it is
 * live); the stale one is then deleted with its own token, or retired for
 * `retryRetiredDeletes` if that failed. Otherwise it is kept with `endpointNeedsUpdate`, and the app calls `create()` with
 * the new endpoint, which answers with `existingId` and a token and retires the stale one.
 */
export class EndpointExistsError extends NostrPushError {
  readonly existingId: string | undefined;
  readonly removed: boolean;

  constructor(cause: NostrPushError, removed: boolean) {
    super(cause.status, cause.body, cause.retryAfter);
    this.name = "EndpointExistsError";
    this.existingId = cause.body?.id;
    this.removed = removed;
  }
}

/** A NIP-98 event was signed by another account than the one the operation is bound to. */
export class SignerMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super("the signer signed as another account than expected; request not sent");
    this.name = "SignerMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

/** A step needs a signature, but only background (prompt-free) work is allowed (`neverSigner`). */
export class NeedsSignerError extends Error {
  constructor() {
    super("this step needs the signer");
    this.name = "NeedsSignerError";
  }
}

/** The signer itself failed or declined; its error is `cause`. */
export class SignerUnavailableError extends Error {
  /** `verifierTimeout`: the check of the signed event did not answer (not the signer). */
  declare readonly detail: string | undefined;

  constructor(cause: unknown, detail?: string) {
    super("the signer is unavailable", { cause });
    this.name = "SignerUnavailableError";
    this.detail = detail;
  }
}
