/**
 * `@nostr-push/sdk/nostr-login`: signer presence for apps that use nostr-login, from its
 * `nlAuth` events only. Imports nothing (not nostr-login, not the manager), so a lazily loaded
 * app can install it before nostr-login's `init` without loading the push code.
 *
 * - `login`/`signup` with a method in `silentMethods` (default `["local"]`: a key in the page)
 *   → `silent`; any other method that can sign (`extension`, `connect`, …) → `interactive`;
 *   `readOnly` and `otp` (not known to sign) → `none`; `logout` → `none`.
 * - nostr-login sends a `logout` right before a `login` when the account or method changes;
 *   a `logout` followed by a `login` within `logoutDebounceMs` is not reported.
 * - Another account than the logged-in one is `none`; before any `nlAuth`, `unknown`.
 * - `whenReady()` resolves at the first `nlAuth`, on `ready()` (call it once `init` finished),
 *   or after `readyTimeoutMs` (nostr-login sends nothing when nobody is logged in).
 * - The signer itself stays `window.nostr`, read at each call (extension mode replaces it).
 */

export type NostrLoginPresenceState = "silent" | "interactive" | "none" | "unknown";

/** The part of `document` the tracker listens on. */
export interface NlAuthTarget {
  addEventListener(type: "nlAuth", listener: (event: unknown) => void): void;
  removeEventListener(type: "nlAuth", listener: (event: unknown) => void): void;
}

export interface TrackNostrLoginOptions {
  /** Methods that sign without any UI (default `["local"]`). */
  silentMethods?: readonly string[];
  /** Where nostr-login dispatches `nlAuth` is `window.document` (default: the global `window`). */
  window?: { document?: NlAuthTarget };
  /** `whenReady()` resolves at the latest after this many ms (default 3000). */
  readyTimeoutMs?: number;
  /** A `logout` followed by a `login` within this many ms is not reported (default 100). */
  logoutDebounceMs?: number;
}

/** A `SignerPresence` (`@nostr-push/sdk/manager`) with `ready` and `dispose`. */
export interface NostrLoginPresence {
  state(account: string): NostrLoginPresenceState;
  whenReady(): Promise<void>;
  onChange(cb: () => void): () => void;
  /** nostr-login's `init` finished (resolves `whenReady`). */
  ready(): void;
  /** Stops listening. */
  dispose(): void;
}

const NOT_SIGNING = ["readOnly", "otp"];

export const trackNostrLogin = (opts: TrackNostrLoginOptions = {}): NostrLoginPresence => {
  const silent = opts.silentMethods ?? ["local"];
  const g = globalThis as { window?: { document?: NlAuthTarget }; document?: NlAuthTarget };
  const target = (opts.window ?? g.window)?.document ?? (opts.window ? undefined : g.document);
  let session: { pubkey: string; method: string } | null | undefined;
  let logoutTimer: ReturnType<typeof setTimeout> | undefined;
  const callbacks = new Set<() => void>();
  let markReady: () => void = () => {};
  const readyPromise = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const readyTimer = setTimeout(() => markReady(), opts.readyTimeoutMs ?? 3000);
  void readyPromise.then(() => clearTimeout(readyTimer));
  const changed = () => {
    for (const cb of [...callbacks]) {
      try {
        cb();
      } catch {
        // A listener's error is its own.
      }
    }
  };
  const onAuth = (event: unknown) => {
    const d = (event as { detail?: { type?: unknown; pubkey?: unknown; method?: unknown } })
      ?.detail;
    if (d?.type === "logout") {
      clearTimeout(logoutTimer);
      logoutTimer = setTimeout(() => {
        session = null;
        changed();
      }, opts.logoutDebounceMs ?? 100);
    } else if (d?.type === "login" || d?.type === "signup") {
      clearTimeout(logoutTimer);
      session =
        typeof d.pubkey === "string" && /^[0-9a-f]{64}$/.test(d.pubkey)
          ? { pubkey: d.pubkey, method: typeof d.method === "string" ? d.method : "connect" }
          : null;
      changed();
    } else {
      return;
    }
    markReady();
  };
  target?.addEventListener("nlAuth", onAuth);
  return {
    state: (account) => {
      if (session === undefined) {
        return "unknown";
      }
      if (session === null || session.pubkey !== account || NOT_SIGNING.includes(session.method)) {
        return "none";
      }
      return silent.includes(session.method) ? "silent" : "interactive";
    },
    whenReady: () => readyPromise,
    onChange: (cb) => {
      callbacks.add(cb);
      return () => {
        callbacks.delete(cb);
      };
    },
    ready: () => markReady(),
    dispose: () => {
      target?.removeEventListener("nlAuth", onAuth);
      clearTimeout(logoutTimer);
      clearTimeout(readyTimer);
      callbacks.clear();
    },
  };
};
