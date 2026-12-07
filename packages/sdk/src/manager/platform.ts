/** Browser seams with lazy global defaults: importing (and constructing) never touches a global. */
import type { WebSocketLike } from "../ws-fetcher.ts";
import type { PlatformSeams, PushState } from "./types.ts";

interface Globals {
  navigator?: {
    serviceWorker?: PlatformSeams["serviceWorker"];
    permissions?: PlatformSeams["permissions"];
    locks?: PlatformSeams["locks"];
    userAgent?: string;
    maxTouchPoints?: number;
    standalone?: boolean;
  };
  Notification?: PlatformSeams["notification"];
  PushManager?: unknown;
  BroadcastChannel?: new (
    name: string,
  ) => ReturnType<NonNullable<PlatformSeams["broadcastChannel"]>>;
  document?: PlatformSeams["document"];
  window?: PlatformSeams["window"];
  location?: PlatformSeams["location"];
  history?: PlatformSeams["history"];
  WebSocket?: new (url: string) => WebSocketLike;
  fetch?: typeof fetch;
}

const g = (): Globals => globalThis as unknown as Globals;

const defaultSupport = (): PushState["support"] => {
  const { navigator: nav } = g();
  if (nav?.serviceWorker && g().PushManager !== undefined && g().Notification !== undefined) {
    return "supported";
  }
  const ua = nav?.userAgent ?? "";
  const ios =
    /iPad|iPhone|iPod/.test(ua) || (ua.includes("Macintosh") && (nav?.maxTouchPoints ?? 0) > 1);
  // iOS Safari has Web Push only in a web app added to the Home Screen.
  return ios && nav?.standalone !== true ? "installRequired" : "unsupported";
};

const DEFAULTS: { [K in keyof PlatformSeams]: () => PlatformSeams[K] } = {
  support: () => defaultSupport,
  serviceWorker: () => g().navigator?.serviceWorker,
  notification: () => g().Notification,
  permissions: () => g().navigator?.permissions,
  locks: () => g().navigator?.locks,
  broadcastChannel: () => {
    const BC = g().BroadcastChannel;
    return BC ? (name: string) => new BC(name) : undefined;
  },
  document: () => g().document,
  window: () => g().window,
  location: () => g().location,
  history: () => g().history,
  webSocket: () => {
    const WS = g().WebSocket;
    return WS ? (url: string) => new WS(url) : undefined;
  },
  fetch: () => (input, init) => {
    const f = g().fetch;
    if (!f) {
      return Promise.reject(new TypeError("fetch is not available"));
    }
    return f(input, init);
  },
  now: () => () => Date.now(),
};

/**
 * The seams: each property is the override when one was given (also `undefined`, meaning
 * "not available"), else the global read at the moment it is used.
 */
export const resolvePlatform = (over: Partial<PlatformSeams> = {}): PlatformSeams => {
  const p = {} as PlatformSeams;
  for (const key of Object.keys(DEFAULTS) as (keyof PlatformSeams)[]) {
    Object.defineProperty(p, key, {
      enumerable: true,
      get: Object.hasOwn(over, key) ? () => over[key] : DEFAULTS[key],
    });
  }
  return p;
};

/** Resolves `p`, or rejects with a `TimeoutError` after `ms`. */
export const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DOMException(`${what} timed out after ${ms} ms`, "TimeoutError")),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
