import type { ErrorCode } from "@nostr-push/protocol";

/** An API error answered as `{"error": code, "message": text, ...extra}`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly extra: Record<string, unknown>;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    extra: Record<string, unknown> = {},
    retryAfter?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.retryAfter = retryAfter;
  }
}

export const badRequest = (message: string) => new ApiError(400, "bad_request", message);
export const notFound = () => new ApiError(404, "not_found", "unknown subscription");
