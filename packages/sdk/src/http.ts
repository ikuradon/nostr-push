import { type ErrorBody, type Nip07Signer, signNip98 } from "@nostr-push/protocol";
import { NostrPushError } from "./errors.ts";

export type Auth =
  | { type: "nip98"; signer: Nip07Signer }
  | { type: "bearer"; token: string }
  | { type: "none" };

export interface HttpResult<T> {
  status: number;
  body: T;
}

const parseRetryAfter = (v: string | null): number | undefined => {
  if (!v) {
    return undefined;
  }
  const n = Number(v);
  if (Number.isFinite(n)) {
    return n;
  }
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, Math.round((t - Date.now()) / 1000));
};

/**
 * One request. NIP-98 events are signed for the exact URL and body bytes; on `401` the
 * request is re-signed once and never looped.
 */
export const request = async <T>(
  fetchFn: typeof fetch,
  method: string,
  url: string,
  auth: Auth,
  body?: unknown,
): Promise<HttpResult<T>> => {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (text !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (auth.type === "nip98") {
      headers.Authorization = await signNip98(auth.signer, { url, method, body: text });
    } else if (auth.type === "bearer") {
      headers.Authorization = `Bearer ${auth.token}`;
    }
    return fetchFn(url, { method, headers, ...(text !== undefined ? { body: text } : {}) });
  };
  let res = await send();
  if (res.status === 401 && auth.type === "nip98") {
    const b = (await res
      .clone()
      .json()
      .catch(() => undefined)) as ErrorBody | undefined;
    if (b?.error === "auth" || b === undefined) {
      res = await send();
    }
  }
  const raw = res.status === 204 ? "" : await res.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    throw new NostrPushError(
      res.status,
      parsed as ErrorBody | undefined,
      parseRetryAfter(res.headers.get("Retry-After")),
    );
  }
  return { status: res.status, body: parsed as T };
};
