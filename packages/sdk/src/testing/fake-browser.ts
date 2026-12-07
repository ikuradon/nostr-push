/**
 * Stand-ins for the browser APIs the manager uses: push manager and subscriptions,
 * notification permission, the Service Worker container, Web Locks, BroadcastChannel,
 * document/window events, the Permissions API and a clock. Test-framework-agnostic.
 */
import { base64urlEncode, randomBytes } from "@nostr-push/protocol";
import { MESSAGE_CLICK, MESSAGE_ENDPOINT_CHANGED, MESSAGE_SYNC } from "@nostr-push/sw/messages";

type Listener = (event: { data: unknown }) => void;

/** A browser `PushSubscription` stand-in. */
export class FakePushSubscription {
  readonly endpoint: string;
  readonly options: { applicationServerKey: ArrayBuffer };
  readonly #p256dh = randomBytes(65);
  readonly #auth = randomBytes(16);
  readonly #pm: FakePushManager;

  constructor(endpoint: string, key: Uint8Array, pm: FakePushManager) {
    this.endpoint = endpoint;
    this.options = { applicationServerKey: key.slice().buffer };
    this.#pm = pm;
  }

  getKey(name: "p256dh" | "auth"): ArrayBuffer {
    return (name === "p256dh" ? this.#p256dh : this.#auth).slice().buffer;
  }

  /** The VAPID key (unpadded base64url) this subscription was made with. */
  get vapidPublicKey(): string {
    return base64urlEncode(new Uint8Array(this.options.applicationServerKey));
  }

  async unsubscribe(): Promise<boolean> {
    if (this.#pm.subscription === this) {
      this.#pm.subscription = null;
    }
    this.#pm.unsubscribes++;
    return true;
  }
}

export class FakePushManager {
  subscription: FakePushSubscription | null = null;
  /** Calls of `subscribe`. */
  subscribes = 0;
  /** Calls of `unsubscribe` on any of its subscriptions. */
  unsubscribes = 0;
  /** Endpoint origin of new subscriptions. */
  endpointOrigin = "https://web.push.apple.com";
  /** The next `subscribe` rejects with this error (once). */
  failSubscribe: Error | undefined;
  #n = 0;
  #hold: { gate: Promise<void>; arrived: () => void } | undefined;

  /** Holds the next `subscribe` (before it creates anything) until `release()`. */
  holdSubscribe(): { reached: Promise<void>; release: () => void } {
    let release = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reached = new Promise<void>((r) => {
      arrived = r;
    });
    this.#hold = { gate, arrived };
    return { reached, release };
  }

  async getSubscription(): Promise<FakePushSubscription | null> {
    return this.subscription;
  }

  async subscribe(opts: {
    userVisibleOnly: boolean;
    applicationServerKey: Uint8Array<ArrayBuffer>;
  }): Promise<FakePushSubscription> {
    this.subscribes++;
    const hold = this.#hold;
    if (hold) {
      this.#hold = undefined;
      hold.arrived();
      await hold.gate;
    }
    const failure = this.failSubscribe;
    if (failure) {
      this.failSubscribe = undefined;
      throw failure;
    }
    const key = base64urlEncode(opts.applicationServerKey);
    if (this.subscription) {
      // As browsers do: the same key returns the existing subscription, another key is refused.
      if (this.subscription.vapidPublicKey === key) {
        return this.subscription;
      }
      throw new DOMException("subscribed with another key", "InvalidStateError");
    }
    this.subscription = new FakePushSubscription(
      `${this.endpointOrigin}/send/${++this.#n}-${base64urlEncode(randomBytes(6))}`,
      opts.applicationServerKey,
      this,
    );
    return this.subscription;
  }

  /** The browser replaced the subscription (same key, new endpoint), as on `pushsubscriptionchange`. */
  rotateEndpoint(): FakePushSubscription {
    const key = this.subscription?.options.applicationServerKey;
    if (!key) {
      throw new Error("no subscription to rotate");
    }
    this.subscription = new FakePushSubscription(
      `${this.endpointOrigin}/send/${++this.#n}-${base64urlEncode(randomBytes(6))}`,
      new Uint8Array(key),
      this,
    );
    return this.subscription;
  }
}

/** `registration.pushManager` stand-in. */
export const fakePushManager = (): FakePushManager => new FakePushManager();

/** `Notification` stand-in: `permission`, and `requestPermission` answering `answer`. */
export interface FakeNotification {
  permission: "default" | "granted" | "denied";
  /** What the next prompt answers (default `"granted"`). */
  answer: "default" | "granted" | "denied";
  /** Calls of `requestPermission`. */
  prompts: number;
  requestPermission(): Promise<"default" | "granted" | "denied">;
}

export const fakeNotification = (
  permission: FakeNotification["permission"] = "default",
): FakeNotification => {
  const n: FakeNotification = {
    permission,
    answer: "granted",
    prompts: 0,
    async requestPermission() {
      n.prompts++;
      if (n.permission === "default") {
        n.permission = n.answer;
      }
      return n.permission;
    },
  };
  return n;
};

/** `navigator.serviceWorker` stand-in: `ready` and `message` events (`post`). */
export class FakeServiceWorker {
  readonly ready: Promise<{ pushManager: FakePushManager }>;
  readonly #listeners = new Set<Listener>();

  constructor(pushManager: FakePushManager) {
    this.ready = Promise.resolve({ pushManager });
  }

  addEventListener(type: string, l: Listener): void {
    if (type === "message") {
      this.#listeners.add(l);
    }
  }

  removeEventListener(type: string, l: Listener): void {
    if (type === "message") {
      this.#listeners.delete(l);
    }
  }

  /** Calls of `startMessages`. */
  started = 0;

  startMessages(): void {
    this.started++;
  }

  /** Message listeners installed now. */
  get listeners(): number {
    return this.#listeners.size;
  }

  /** Posts a message from the worker to this page. */
  post(data: unknown): void {
    for (const l of [...this.#listeners]) {
      l({ data });
    }
  }

  /** A notification was clicked: `notification` is its routing, as the worker posts it. */
  postClick(notification: object): void {
    this.post({ type: MESSAGE_CLICK, notification });
  }

  /** The browser replaced the push subscription. */
  postEndpointChanged(): void {
    this.post({ type: MESSAGE_ENDPOINT_CHANGED });
  }

  /** A wake push: sync the account `to`. */
  postSync(to: string): void {
    this.post({ type: MESSAGE_SYNC, to });
  }
}

/** `navigator.serviceWorker` stand-in on `pushManager`. */
export const fakeServiceWorker = (
  pushManager: FakePushManager = new FakePushManager(),
): FakeServiceWorker => new FakeServiceWorker(pushManager);

/** `navigator.locks` stand-in: one FIFO per lock name (share it between "tabs"). */
export class FakeLocks {
  readonly #tails = new Map<string, Promise<unknown>>();
  /** Calls of `request`. */
  requests = 0;

  request<T>(name: string, fn: () => Promise<T>): Promise<T> {
    this.requests++;
    const tail = this.#tails.get(name) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    this.#tails.set(
      name,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }
}

/** `navigator.locks` stand-in. */
export const fakeLocks = (): FakeLocks => new FakeLocks();

export class FakeChannel {
  readonly name: string;
  readonly #hub: FakeBroadcastHub;
  readonly #listeners = new Set<Listener>();
  closed = false;

  constructor(name: string, hub: FakeBroadcastHub) {
    this.name = name;
    this.#hub = hub;
  }

  postMessage(data: unknown): void {
    this.#hub.deliver(this, data);
  }

  addEventListener(type: string, l: Listener): void {
    if (type === "message") {
      this.#listeners.add(l);
    }
  }

  removeEventListener(type: string, l: Listener): void {
    if (type === "message") {
      this.#listeners.delete(l);
    }
  }

  close(): void {
    this.closed = true;
  }

  receive(data: unknown): void {
    for (const l of [...this.#listeners]) {
      l({ data });
    }
  }
}

/** BroadcastChannel stand-in: channels of one hub with the same name reach each other. */
export class FakeBroadcastHub {
  readonly channels: FakeChannel[] = [];
  /** Every message posted, in order. */
  readonly posted: unknown[] = [];

  /** Use as the `broadcastChannel` seam. */
  readonly open = (name: string): FakeChannel => {
    const c = new FakeChannel(name, this);
    this.channels.push(c);
    return c;
  };

  deliver(from: FakeChannel, data: unknown): void {
    if (from.closed) {
      return;
    }
    this.posted.push(data);
    const copy = structuredClone(data);
    for (const c of this.channels) {
      if (c !== from && c.name === from.name && !c.closed) {
        // Asynchronous, as in browsers.
        setTimeout(() => {
          if (!c.closed) {
            c.receive(copy);
          }
        }, 0);
      }
    }
  }
}

/** `BroadcastChannel` stand-in: its `open` is the `broadcastChannel` platform seam. */
export const fakeBroadcastChannel = (): FakeBroadcastHub => new FakeBroadcastHub();

/** An event target for `document` (with `visibilityState`) or `window` events. */
export class FakeEventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  readonly #listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, l: () => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(l);
  }

  removeEventListener(type: string, l: () => void): void {
    this.#listeners.get(type)?.delete(l);
  }

  /** Listeners of `type` (all types when omitted) installed now. */
  listeners(type?: string): number {
    if (type !== undefined) {
      return this.#listeners.get(type)?.size ?? 0;
    }
    let n = 0;
    for (const set of this.#listeners.values()) {
      n += set.size;
    }
    return n;
  }

  dispatch(type: string): void {
    for (const l of [...(this.#listeners.get(type) ?? [])]) {
      l();
    }
  }
}

/** `navigator.permissions` stand-in for `notifications`: `change()` fires a change event. */
export class FakePermissions {
  readonly status = new FakeEventTarget();

  async query(_: { name: string }): Promise<FakeEventTarget> {
    return this.status;
  }

  change(): void {
    this.status.dispatch("change");
  }
}

/** A clock in milliseconds that moves only when told. */
export class FakeClock {
  ms: number;

  constructor(ms = Date.now()) {
    this.ms = ms;
  }

  readonly now = (): number => this.ms;

  advance(ms: number): void {
    this.ms += ms;
  }
}
