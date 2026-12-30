import type { ErrorCode } from "@nostr-push/protocol";

/**
 * Codes of this gateway beyond the NIP's table (clients branch on those, otherwise on the
 * status): `capacity`, a gateway-wide cap, and `unavailable`, a callback that is not taken at
 * present (both 503, try later).
 */
export type GatewayErrorCode = ErrorCode | "capacity" | "unavailable";

/** An API error answered as `{"error": code, "message": text, ...extra}`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: GatewayErrorCode;
  readonly extra: Record<string, unknown>;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: GatewayErrorCode,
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

export const tooLarge = () => new ApiError(413, "too_large", "body too large");
export const badRequest = (message: string) => new ApiError(400, "bad_request", message);
export const notFound = () => new ApiError(404, "not_found", "unknown subscription");
