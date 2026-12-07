/** A manager wired to the fakes (one "tab"); share parts between calls to model several tabs. */
import { MemoryRecordStore } from "@nostr-push/sw/store";
import { facade, Manager } from "../manager/core.ts";
import type { NostrPush, NostrPushOptions } from "../manager/types.ts";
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
import { FakeGateway } from "./fake-gateway.ts";
import { type FakeSigner, fakeSigner } from "./fake-signer.ts";

export interface TestPush {
  /** What `createNostrPush` returns. */
  push: NostrPush;
  /** The manager behind `push` (internals such as the click buffer). */
  manager: Manager;
  gateway: FakeGateway;
  signer: FakeSigner;
  store: MemoryRecordStore;
  pushManager: FakePushManager;
  notification: FakeNotification;
  serviceWorker: FakeServiceWorker;
  locks: FakeLocks;
  channels: FakeBroadcastHub;
  document: FakeEventTarget;
  window: FakeEventTarget;
  permissions: FakePermissions;
  clock: FakeClock;
}

export interface TestPushOverrides
  extends Partial<Omit<TestPush, "push" | "manager" | "serviceWorker">> {
  /** Manager options; `platform` entries override the fakes. */
  options?: NostrPushOptions;
  /** The configured `gateway` option (default: the fake gateway's origin; `null`: none). */
  configuredGateway?: string | null;
}

/**
 * A manager on fakes: gateway, signer, store, push manager, notification (granted unless
 * given), Service Worker, locks, broadcast channel, document/window events, permissions and
 * clock. Pass the same `store`, `gateway`, `pushManager`, `notification`, `locks` and
 * `channels` to a second call to get a second tab of the same browser.
 */
export const createTestPush = (over: TestPushOverrides = {}): TestPush => {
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
  const options = over.options ?? {};
  const configured = over.configuredGateway === undefined ? gateway.origin : over.configuredGateway;
  const manager = new Manager({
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
      fetch: gateway.fetch,
      now: clock.now,
      ...options.platform,
    },
  });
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
  };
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
