import {
  buildNip98Template,
  type ErrorBody,
  type Nip07Signer,
  nip98Header,
} from "@nostr-push/protocol";
import { NostrPushError, SignerMismatchError } from "./errors.ts";

export type Auth =
  | {
      type: "nip98";
      signer: Nip07Signer;
      /** Refuse to send unless the signed event is this account's (checked on every attempt). */
      expectedPubkey?: string;
    }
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

export interface RequestOptions {
  /** Every signal that cancels this request (client-wide and per call). */
  signals?: readonly (AbortSignal | undefined)[];
  /** Bound on each network attempt (fetch and body read; NIP-98 signing excluded). */
  timeoutMs?: number;
  /**
   * Runs after signing (and the pubkey check) and before each fetch: local writes that must
   * precede the request but not a refused or cancelled one.
   */
  beforeFetch?: () => Promise<void>;
}

/** Rejects with an aborted signal's reason before work that could prompt (signing). */
export const throwIfAborted = (signals: readonly (AbortSignal | undefined)[] = []): void => {
  for (const s of signals) {
    if (s?.aborted) {
      throw s.reason;
    }
  }
};

/**
 * Runs `run` with a signal that aborts on any of `signals` or after `timeoutMs`, and rejects
 * at that moment even if `run` ignores its signal (a custom or mocked fetch may).
 */
export const withDeadline = <T>(
  run: (signal: AbortSignal) => Promise<T>,
  opts: RequestOptions = {},
): Promise<T> => {
  const ctl = new AbortController();
  const cleanups: (() => void)[] = [];
  return new Promise<T>((resolve, reject) => {
    const abort = (reason: unknown) => {
      ctl.abort(reason);
      reject(reason);
    };
    for (const s of opts.signals ?? []) {
      if (!s) {
        continue;
      }
      if (s.aborted) {
        abort(s.reason);
        return;
      }
      const onAbort = () => abort(s.reason);
      s.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => s.removeEventListener("abort", onAbort));
    }
    const ms = opts.timeoutMs;
    if (ms !== undefined && Number.isFinite(ms) && ms > 0) {
      const timer = setTimeout(
        () => abort(new DOMException(`request timed out after ${ms} ms`, "TimeoutError")),
        ms,
      );
      cleanups.push(() => clearTimeout(timer));
    }
    run(ctl.signal).then(resolve, reject);
  }).finally(() => {
    for (const c of cleanups) {
      c();
    }
  });
};

/**
 * One request. NIP-98 events are signed for the exact URL and body bytes; on `401` the
 * request is re-signed once and never looped. Each attempt (fetch and body read) is bounded
 * by `timeoutMs` and cancelled by any of `signals`; signing is not timed.
 */
export const request = async <T>(
  fetchFn: typeof fetch,
  method: string,
  url: string,
  auth: Auth,
  body?: unknown,
  opts: RequestOptions = {},
): Promise<HttpResult<T>> => {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const send = async (): Promise<{ res: Response; raw: string }> => {
    throwIfAborted(opts.signals);
    const headers: Record<string, string> = {};
    if (text !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (auth.type === "nip98") {
      const event = await auth.signer.signEvent(buildNip98Template({ url, method, body: text }));
      if (auth.expectedPubkey !== undefined && event.pubkey !== auth.expectedPubkey) {
        // The signer switched accounts: the gateway would act for another account.
        throw new SignerMismatchError(auth.expectedPubkey, event.pubkey);
      }
      headers.Authorization = nip98Header(event);
    } else if (auth.type === "bearer") {
      headers.Authorization = `Bearer ${auth.token}`;
    }
    throwIfAborted(opts.signals);
    await opts.beforeFetch?.();
    return withDeadline(async (signal) => {
      const res = await fetchFn(url, {
        method,
        headers,
        signal,
        ...(text !== undefined ? { body: text } : {}),
      });
      return { res, raw: res.status === 204 ? "" : await res.text() };
    }, opts);
  };
  const parse = (raw: string): unknown => {
    try {
      return raw ? JSON.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  };
  let { res, raw } = await send();
  if (res.status === 401 && auth.type === "nip98") {
    const b = parse(raw) as ErrorBody | undefined;
    if (b?.error === "auth" || b === undefined) {
      ({ res, raw } = await send());
    }
  }
  const parsed = parse(raw);
  if (!res.ok) {
    throw new NostrPushError(
      res.status,
      parsed as ErrorBody | undefined,
      parseRetryAfter(res.headers.get("Retry-After")),
    );
  }
  return { status: res.status, body: parsed as T };
};
