/** A Service-Worker-like global for tests: records notifications, messages and fetches. */
import type {
  NotificationOptionsLike,
  PushSubscriptionLike,
  ServiceWorkerScopeLike,
  WindowClientLike,
} from "../src/index.ts";

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Responder = (call: FetchCall) => Response | Promise<Response>;

export const json = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export class FakeClient implements WindowClientLike {
  messages: unknown[] = [];
  focusCount = 0;
  focused?: boolean;
  visibilityState?: string;
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  postMessage(m: unknown): void {
    this.messages.push(m);
  }
  async focus(): Promise<unknown> {
    this.focusCount++;
    return this;
  }
}

export class FakeScope implements ServiceWorkerScopeLike {
  listeners = new Map<string, ((e: never) => void)[]>();
  shown: { title: string; options: NotificationOptionsLike }[] = [];
  opened: string[] = [];
  windows: FakeClient[] = [];
  calls: FetchCall[] = [];
  responder: Responder = () => json(500);
  nextSubscription: PushSubscriptionLike | undefined;
  location = { origin: "https://app.example.com" };

  registration = {
    showNotification: async (title: string, options: NotificationOptionsLike = {}) => {
      this.shown.push({ title, options });
    },
    pushManager: {
      subscribe: async () => {
        if (!this.nextSubscription) {
          throw new Error("cannot subscribe");
        }
        return this.nextSubscription;
      },
      getSubscription: async () => this.nextSubscription ?? null,
    },
  };

  clients = {
    matchAll: async () => this.windows,
    openWindow: async (url: string) => {
      this.opened.push(url);
      return null;
    },
  };

  fetch: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    this.calls.push(call);
    return this.responder(call);
  };

  addEventListener(type: string, listener: (e: never) => void): void {
    const l = this.listeners.get(type) ?? [];
    l.push(listener);
    this.listeners.set(type, l);
  }

  /** Dispatches an event and returns the `waitUntil` promises without waiting for them. */
  start(type: string, event: Record<string, unknown>): Promise<unknown[]> {
    const pending: Promise<unknown>[] = [];
    const e = { ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) };
    for (const l of this.listeners.get(type) ?? []) {
      l(e as never);
    }
    return Promise.all(pending);
  }

  /** Dispatches an event and waits for everything passed to `waitUntil`. */
  async dispatch(type: string, event: Record<string, unknown>): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const e = { ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) };
    for (const l of this.listeners.get(type) ?? []) {
      l(e as never);
    }
    await Promise.all(pending);
  }
}

export const pushData = (payload: unknown) => ({
  data: {
    json: () => (typeof payload === "string" ? JSON.parse(payload) : payload),
    text: () => JSON.stringify(payload),
  },
});

export const fakeSubscription = (
  endpoint: string,
  appKey = new Uint8Array(65).fill(4),
): PushSubscriptionLike => ({
  endpoint,
  options: { applicationServerKey: appKey.buffer as ArrayBuffer, userVisibleOnly: true },
  getKey: (name) =>
    new Uint8Array(name === "p256dh" ? 65 : 16).fill(name === "p256dh" ? 4 : 7)
      .buffer as ArrayBuffer,
});
