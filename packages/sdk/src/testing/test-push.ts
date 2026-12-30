/** A manager wired to the fakes (one "tab"); share parts between calls to model several tabs. */
import { MemoryRecordStore, type RecordStore } from "@nostr-push/sw/store";
import { facade, Manager } from "../manager/core.ts";
import { withSources } from "../manager/sources.ts";
import type { NostrPush, NostrPushCoreOptions } from "../manager/types.ts";
import { type Nip9aHooks, type Nip9aPush, type SignatureAsk, withNip9a } from "../nip9a/index.ts";
import { verifyEvent } from "../verify.ts";
import {
  FakeBroadcastHub,
  FakeClock,
  FakeEventTarget,
  FakeLocks,
  type FakeNotification,
  FakePermissions,
  FakePushManager,
  FakeServiceWorker,
  fakeNotification,
} from "./fake-browser.ts";
import { FakeGateway, nowhere } from "./fake-gateway.ts";
import { FakeRelays } from "./fake-relays.ts";
import { type FakeSigner, fakeSigner } from "./fake-signer.ts";

export interface TestPush {
  /** What `createNostrPush` returns. */
  push: NostrPush;
  gateway: FakeGateway;
  signer: FakeSigner;
  store: RecordStore;
  pushManager: FakePushManager;
  notification: FakeNotification;
  serviceWorker: FakeServiceWorker;
  locks: FakeLocks;
  channels: FakeBroadcastHub;
  document: FakeEventTarget;
  window: FakeEventTarget;
  permissions: FakePermissions;
  clock: FakeClock;
  /** Relays the built-in fetcher reaches, and their NIP-11 documents. */
  relays: FakeRelays;
  /** The page's URL: set a tap fragment before `start()` for a cold tap. */
  location: { href: string };
}

export interface TestPushOverrides
  extends Partial<Omit<TestPush, "push" | "serviceWorker" | "location">> {
  /** Manager options; `platform` entries override the fakes. */
  options?: Partial<NostrPushCoreOptions>;
  /** The configured `gateway` option (default: the fake gateway's origin; `null`: none). */
  configuredGateway?: string | null;
  location?: { href: string };
}

/** `createTestPush` plus the manager behind `push`, for the SDK's own tests (not exported). */
export const createTestPushWithManager = (
  over: TestPushOverrides = {},
): TestPush & { manager: Manager } => {
  const gateway = over.gateway ?? new FakeGateway();
  const signer = over.signer ?? fakeSigner();
  const store = over.store ?? new MemoryRecordStore();
  const pushManager = over.pushManager ?? new FakePushManager();
  const notification = over.notification ?? fakeNotification("granted");
  const serviceWorker = new FakeServiceWorker(pushManager);
  const locks = over.locks ?? new FakeLocks();
  const channels = over.channels ?? new FakeBroadcastHub();
  const document = over.document ?? new FakeEventTarget();
  const window = over.window ?? new FakeEventTarget();
  const permissions = over.permissions ?? new FakePermissions();
  const clock = over.clock ?? new FakeClock();
  const relays = over.relays ?? new FakeRelays();
  const location = over.location ?? { href: "https://app.example.com/" };
  if (gateway.elsewhere === nowhere) {
    gateway.elsewhere = relays.fetch;
  }
  relays.reach = gateway.fetch;
  const options = over.options ?? {};
  const configured = over.configuredGateway === undefined ? gateway.origin : over.configuredGateway;
  const plain = new Manager({
    ...(configured !== null ? { gateway: configured } : {}),
    signer,
    store,
    verifier: verifyEvent,
    ...options,
    platform: {
      support: () => "supported",
      serviceWorker,
      notification,
      permissions,
      locks,
      broadcastChannel: channels.open,
      document,
      window,
      location,
      history: {
        state: null,
        replaceState: (_data, _unused, url) => {
          location.href = new URL(url, location.href).href;
        },
      },
      webSocket: relays.open,
      fetch: gateway.fetch,
      now: clock.now,
      ...options.platform,
    },
  });
  const manager = withSources(plain, options.relaySources);
  return {
    push: facade(manager),
    manager,
    gateway,
    signer,
    store,
    pushManager,
    notification,
    serviceWorker,
    locks,
    channels,
    document,
    window,
    permissions,
    clock,
    relays,
    location,
  };
};

/**
 * A manager on fakes: gateway, signer, store, push manager, notification (granted unless
 * given), Service Worker, locks, broadcast channel, document/window events, permissions,
 * clock, relays (no socket leaves the process) and the page URL. Signatures are checked with
 * the built-in verifier. Pass the same `store`, `gateway`, `pushManager`, `notification`,
 * `locks` and `channels` to a second call to get a second tab of the same browser.
 */
export const createTestPush = (over: TestPushOverrides = {}): TestPush => {
  const { manager: _, ...test } = createTestPushWithManager(over);
  return test;
};

/** `createTestPush` with `nip9a: true`. */
export interface TestNip9aPush extends TestPush {
  push: Nip9aPush;
  /** What the user was asked to agree to, in order. */
  asks: SignatureAsk[];
  /** What the user answers (default: yes). */
  agree: boolean;
}

/**
 * `createTestPush` for `createNostrPush` of `@nostr-push/sdk/nip9a`: the gateway takes calls from
 * relays, `relays.publish` is the `publish` hook, and `agree` answers `confirmSignatures`.
 * `hooks` replaces hooks.
 */
export const createTestNip9aPush = (
  over: TestPushOverrides & { hooks?: Partial<Nip9aHooks> } = {},
): TestNip9aPush => {
  const { hooks, ...rest } = over;
  const { manager, ...test } = createTestPushWithManager({
    ...rest,
    gateway: over.gateway ?? new FakeGateway(undefined, { accepts_nip9a: true }),
  });
  const asks: SignatureAsk[] = [];
  const all: TestNip9aPush = {
    ...test,
    asks,
    agree: true,
    push: withNip9a(manager, {
      ...over.options,
      verifier: verifyEvent,
      nip9a: true,
      publish: test.relays.publish,
      confirmSignatures: (ask) => {
        asks.push(ask);
        return all.agree;
      },
      ...hooks,
    }),
  };
  return all;
};

/** Resolves once nothing runs in this manager's tab (`state.busy === null`). */
export const idle = (push: NostrPush): Promise<void> =>
  new Promise((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | undefined;
    unsubscribe = push.subscribe((s) => {
      if (!done && s.busy === null) {
        done = true;
        resolve();
        unsubscribe?.();
      }
    });
    if (done) {
      unsubscribe();
    }
  });
