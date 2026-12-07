/** Browser helpers around `PushManager` (GUIDE §4 order: register early, subscribe on a tap). */
import { base64urlDecode, base64urlEncode } from "@nostr-push/protocol";
import type { PushSubscriptionJson } from "./client.ts";

interface BrowserPushSubscription {
  endpoint: string;
  options?: { applicationServerKey?: ArrayBuffer | null };
  getKey(name: "p256dh" | "auth"): ArrayBuffer | null;
  unsubscribe(): Promise<boolean>;
}

interface BrowserPushManager {
  getSubscription(): Promise<BrowserPushSubscription | null>;
  subscribe(opts: {
    userVisibleOnly: boolean;
    applicationServerKey: Uint8Array<ArrayBuffer>;
  }): Promise<BrowserPushSubscription>;
}

export const subscriptionJson = (s: BrowserPushSubscription): PushSubscriptionJson => {
  const p256dh = s.getKey("p256dh");
  const auth = s.getKey("auth");
  if (!p256dh || !auth) {
    throw new Error("push subscription has no keys");
  }
  return {
    endpoint: s.endpoint,
    keys: {
      p256dh: base64urlEncode(new Uint8Array(p256dh)),
      auth: base64urlEncode(new Uint8Array(auth)),
    },
  };
};

/** The VAPID key a browser subscription is bound to (unpadded base64url). */
export const subscriptionVapidKey = (s: BrowserPushSubscription): string | undefined => {
  const k = s.options?.applicationServerKey;
  return k ? base64urlEncode(new Uint8Array(k)) : undefined;
};

/**
 * Subscribe with the gateway key. An existing subscription bound to another key is
 * unsubscribed first (one push subscription per origin and VAPID key).
 */
export const subscribeWithKey = async (
  pushManager: BrowserPushManager,
  vapidPublicKey: string,
): Promise<{ subscription: PushSubscriptionJson; replaced: boolean }> => {
  const existing = await pushManager.getSubscription();
  let replaced = false;
  if (existing) {
    if (subscriptionVapidKey(existing) === base64urlEncode(base64urlDecode(vapidPublicKey))) {
      return { subscription: subscriptionJson(existing), replaced: false };
    }
    await existing.unsubscribe();
    replaced = true;
  }
  const s = await pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64urlDecode(vapidPublicKey) as Uint8Array<ArrayBuffer>,
  });
  return { subscription: subscriptionJson(s), replaced };
};
