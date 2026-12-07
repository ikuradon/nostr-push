/**
 * Service Worker side of NIP-WP (dependency-free once bundled).
 *
 * - `push`: always shows a notification (iOS revokes subscriptions otherwise), routes by the
 *   local record (selected gateway, `sub`, `to`), handles control pushes and falls back to
 *   generic text.
 * - `notificationclick`: focuses or opens the app for the account in `to`.
 * - `pushsubscriptionchange`: bearer `PUT /endpoint` for every current record.
 * - `expiring`: bearer renew of the account's current subscription.
 */
import {
  base64urlEncode,
  bytesToHex,
  type EventPayload,
  notificationKey,
  type PayloadType,
  payloadType,
  utf8Encode,
} from "@nostr-push/protocol/light";
import { type BearerApi, bearerApi } from "./api.ts";
import {
  activationKey,
  IndexedDbRecordStore,
  type RecordStore,
  type RoutingRecord,
  SELECTED_KEY,
  type SelectedGateway,
} from "./store.ts";
import { DEFAULT_TEXTS, type NotificationTexts } from "./texts.ts";

/* Minimal structural types so the module needs neither the DOM nor the WebWorker lib. */

export interface PushMessageDataLike {
  json(): unknown;
  text(): string;
}
export interface ExtendableEventLike {
  waitUntil(p: Promise<unknown>): void;
}
export interface PushEventLike extends ExtendableEventLike {
  data: PushMessageDataLike | null;
}
export interface NotificationLike {
  data: unknown;
  tag?: string;
  close(): void;
}
export interface NotificationEventLike extends ExtendableEventLike {
  notification: NotificationLike;
  action?: string;
}
export interface PushSubscriptionLike {
  endpoint: string;
  options?: { applicationServerKey?: ArrayBuffer | null; userVisibleOnly?: boolean };
  getKey(name: "p256dh" | "auth"): ArrayBuffer | null;
  toJSON?(): unknown;
}
export interface PushSubscriptionChangeEventLike extends ExtendableEventLike {
  oldSubscription?: PushSubscriptionLike | null;
  newSubscription?: PushSubscriptionLike | null;
}
export interface WindowClientLike {
  url: string;
  focus?(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
  postMessage(message: unknown): void;
}
export interface NotificationOptionsLike {
  body?: string;
  tag?: string;
  data?: unknown;
  icon?: string;
  badge?: string;
  renotify?: boolean;
}
export interface ServiceWorkerScopeLike {
  addEventListener(type: string, listener: (event: never) => void): void;
  registration: {
    showNotification(title: string, options?: NotificationOptionsLike): Promise<void>;
    pushManager?: {
      subscribe(options: {
        userVisibleOnly: boolean;
        applicationServerKey?: ArrayBuffer | Uint8Array | string | null;
      }): Promise<PushSubscriptionLike>;
      getSubscription(): Promise<PushSubscriptionLike | null>;
    };
  };
  clients: {
    matchAll(options?: {
      type?: string;
      includeUncontrolled?: boolean;
    }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  location: { origin: string };
  fetch?: typeof fetch;
}

/** Data attached to every notification for tap routing. Never contains previews or tokens. */
export interface NotificationRouting {
  gateway: string | null;
  sub: string | null;
  to: string | null;
  type: PayloadType;
  id?: string;
  kind?: number;
  category?: string;
  relay?: string;
}

export const MESSAGE_SYNC = "nostr-push:sync";
export const MESSAGE_CLICK = "nostr-push:click";

export interface NostrPushWorkerOptions {
  store?: RecordStore;
  fetch?: typeof fetch;
  texts?: Partial<NotificationTexts>;
  icon?: string;
  badge?: string;
  /** URL opened on tap when no window is open. Default: scope root with query parameters. */
  clickUrl?: (routing: NotificationRouting) => string;
  /** Renew the current subscription from the worker at most this often (seconds). */
  renewIntervalSeconds?: number;
  /** Clock in seconds (tests). */
  now?: () => number;
  /** Called on unexpected errors; must not log payloads, tokens or endpoints. */
  onError?: (stage: string, error: unknown) => void;
}

const DAY = 86400;

const hashTag = async (parts: string[]): Promise<string> => {
  const input = utf8Encode(parts.join("\n"));
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = new Uint8Array(await subtle.digest("SHA-256", input as Uint8Array<ArrayBuffer>));
    return `np-${bytesToHex(digest).slice(0, 32)}`;
  }
  return `np-${parts.join("|")}`;
};

const keyB64 = (k: ArrayBuffer | null | undefined): string | undefined =>
  k ? base64urlEncode(new Uint8Array(k)) : undefined;

export interface NostrPushWorker {
  handlePush(event: PushEventLike): Promise<void>;
  handleNotificationClick(event: NotificationEventLike): Promise<void>;
  handleSubscriptionChange(event: PushSubscriptionChangeEventLike): Promise<void>;
}

/** Creates the handlers without registering them (for custom wiring and tests). */
export const createNostrPushWorker = (
  scope: ServiceWorkerScopeLike,
  options: NostrPushWorkerOptions = {},
): NostrPushWorker => {
  const texts: NotificationTexts = { ...DEFAULT_TEXTS, ...options.texts };
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const fetchFn = options.fetch ?? scope.fetch?.bind(scope) ?? globalThis.fetch.bind(globalThis);
  const api: BearerApi = bearerApi(fetchFn);
  let storeInstance = options.store;
  const store = (): RecordStore => {
    storeInstance ??= new IndexedDbRecordStore();
    return storeInstance;
  };
  const report = (stage: string, e: unknown) => options.onError?.(stage, e);
  const renewInterval = options.renewIntervalSeconds ?? DAY;

  const show = async (title: string, body: string, routing: NotificationRouting) => {
    const tag = await hashTag([
      routing.gateway ?? "",
      routing.sub ?? "",
      routing.to ?? "",
      routing.type === "event" ? `event:${routing.id}` : routing.type,
    ]);
    const opts: NotificationOptionsLike = { body, tag, data: { nostrPush: routing } };
    if (options.icon) {
      opts.icon = options.icon;
    }
    if (options.badge) {
      opts.badge = options.badge;
    }
    await scope.registration.showNotification(title, opts);
  };

  const postToClients = async (message: unknown) => {
    try {
      const clients = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of clients) {
        c.postMessage(message);
      }
    } catch (e) {
      report("clients", e);
    }
  };

  const renew = async (rec: RoutingRecord): Promise<boolean> => {
    try {
      const expiresAt = await api.renew(rec.gateway, rec.sub, rec.token);
      if (expiresAt === undefined) {
        return false;
      }
      await store().putRecord({ ...rec, expiresAt, lastRenewAt: now() });
      return true;
    } catch (e) {
      report("renew", e);
      return false;
    }
  };

  const handlePush = async (event: PushEventLike): Promise<void> => {
    let title = texts.genericTitle;
    let body = texts.genericBody;
    let routing: NotificationRouting = { gateway: null, sub: null, to: null, type: "generic" };
    try {
      let payload: unknown;
      try {
        payload = event.data?.json();
      } catch {
        payload = undefined;
      }
      const type = payloadType(payload);
      const p = payload as Record<string, unknown>;
      const selected = await store().getValue<SelectedGateway>(SELECTED_KEY);
      const gateway = selected?.api;
      const sub = type === "generic" && typeof p?.sub !== "string" ? undefined : (p?.sub as string);
      const to = typeof p?.to === "string" ? (p.to as string) : undefined;
      const rec =
        gateway && sub && to && type !== "generic"
          ? await store().getRecord(gateway, sub, to)
          : undefined;

      if (!rec) {
        // No local record: generic text, no token. An activation code may beat the create
        // response; keep it with its sub and to.
        if (type === "activation" && gateway && sub && to) {
          await store().setValue(activationKey(gateway, sub, to), {
            gateway,
            sub,
            to,
            code: p.activation as string,
            receivedAt: now(),
          });
        }
        if (to) {
          await postToClients({ type: MESSAGE_SYNC, to });
        }
        return;
      }

      routing = { gateway: selected?.origin ?? gateway ?? null, sub: rec.sub, to: rec.to, type };
      if (rec.retired) {
        // A push for a subscription this client retired: delete it with that record's token.
        if (await api.remove(rec.gateway, rec.sub, rec.token)) {
          await store().deleteRecord(rec.gateway, rec.sub, rec.to);
        }
        return;
      }

      switch (type) {
        case "event": {
          const ev = payload as EventPayload;
          routing = {
            ...routing,
            id: ev.id,
            kind: ev.kind,
            category: String(ev.category),
            ...(typeof ev.relay === "string" ? { relay: ev.relay } : {}),
          };
          const known = texts.categoryTitles[String(ev.category)];
          title = known ?? texts.genericTitle;
          body =
            known && typeof ev.preview === "string" && ev.preview.length > 0
              ? ev.preview
              : texts.genericBody;
          if (!known) {
            await postToClients({ type: MESSAGE_SYNC, to: rec.to });
          }
          break;
        }
        case "wake": {
          title = texts.wakeTitle;
          body = texts.wakeBody(typeof p.count === "number" ? p.count : undefined);
          await postToClients({ type: MESSAGE_SYNC, to: rec.to });
          break;
        }
        case "activation": {
          title = texts.activationTitle;
          body = texts.activationBody;
          await api.activate(rec.gateway, rec.sub, rec.token, p.activation as string);
          break;
        }
        case "expiring": {
          title = texts.expiringTitle;
          body = (await renew(rec)) ? texts.expiringRenewedBody : texts.expiringFailedBody;
          break;
        }
        case "test": {
          title = texts.testTitle;
          body = texts.testBody;
          break;
        }
        default: {
          await postToClients({ type: MESSAGE_SYNC, to: rec.to });
        }
      }

      if (type !== "expiring" && now() - (rec.lastRenewAt ?? rec.createdAt) >= renewInterval) {
        const fresh = await store().getRecord(rec.gateway, rec.sub, rec.to);
        if (fresh && !fresh.retired) {
          await renew(fresh);
        }
      }
    } catch (e) {
      report("push", e);
    } finally {
      await show(title, body, routing);
    }
  };

  const handleNotificationClick = async (event: NotificationEventLike): Promise<void> => {
    event.notification.close();
    const data = event.notification.data as { nostrPush?: NotificationRouting } | null;
    const routing = data?.nostrPush;
    if (!routing) {
      return;
    }
    const clients = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
    const msg = { type: MESSAGE_CLICK, notification: routing };
    const client = clients[0];
    if (client) {
      client.postMessage(msg);
      await client.focus?.();
      return;
    }
    const url = options.clickUrl
      ? options.clickUrl(routing)
      : (() => {
          const u = new URL("/", scope.location.origin);
          if (routing.to) {
            u.searchParams.set("nostr-push-to", routing.to);
          }
          if (routing.id) {
            u.searchParams.set("nostr-push-event", routing.id);
          }
          return u.toString();
        })();
    await scope.clients.openWindow(url);
  };

  const handleSubscriptionChange = async (event: PushSubscriptionChangeEventLike) => {
    const selected = await store().getValue<SelectedGateway>(SELECTED_KEY);
    if (!selected) {
      return;
    }
    let next = event.newSubscription ?? null;
    if (!next && scope.registration.pushManager) {
      const appKey = event.oldSubscription?.options?.applicationServerKey ?? null;
      try {
        next = await scope.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        });
      } catch (e) {
        report("resubscribe", e);
      }
    }
    const records = (await store().listRecords()).filter(
      (r) => r.gateway === selected.api && !r.retired,
    );
    const p256dh = keyB64(next?.getKey("p256dh"));
    const auth = keyB64(next?.getKey("auth"));
    const vapid = keyB64(next?.options?.applicationServerKey) ?? selected.vapidPublicKey;
    for (const r of records) {
      let ok = false;
      if (next && p256dh && auth && vapid) {
        try {
          const res = await api.replaceEndpoint(r.gateway, r.sub, r.token, {
            endpoint: next.endpoint,
            keys: { p256dh, auth },
            vapid_public_key: vapid,
          });
          ok = res.status === 200;
        } catch (e) {
          report("replace-endpoint", e);
        }
      }
      // Origin changes need NIP-98 and a missing subscription is re-created only in the
      // foreground: leave both to the page.
      await store().putRecord({ ...r, endpointNeedsUpdate: !ok });
    }
    await postToClients({ type: "nostr-push:endpoint-changed" });
  };

  return { handlePush, handleNotificationClick, handleSubscriptionChange };
};

/** Registers the handlers on a Service Worker global scope. */
export const installNostrPush = (
  scope: ServiceWorkerScopeLike,
  options: NostrPushWorkerOptions = {},
): NostrPushWorker => {
  const w = createNostrPushWorker(scope, options);
  scope.addEventListener("push", ((e: PushEventLike) => {
    e.waitUntil(w.handlePush(e));
  }) as (event: never) => void);
  scope.addEventListener("notificationclick", ((e: NotificationEventLike) => {
    e.waitUntil(w.handleNotificationClick(e));
  }) as (event: never) => void);
  scope.addEventListener("pushsubscriptionchange", ((e: PushSubscriptionChangeEventLike) => {
    e.waitUntil(w.handleSubscriptionChange(e));
  }) as (event: never) => void);
  return w;
};

export { notificationKey };
