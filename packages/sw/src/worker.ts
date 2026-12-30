/**
 * Service Worker side of NIP-WP (dependency-free once bundled).
 *
 * - `push`: always shows a notification (iOS revokes subscriptions otherwise), routes by the
 *   local record (selected gateway, `sub`, `to`), handles control pushes and falls back to
 *   generic text.
 * - The notification is shown first, after at most a bounded IndexedDB lookup; network work
 *   (activation, renew, retired deletes) follows, each call bounded.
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
  previewLine,
  utf8Encode,
} from "@nostr-push/protocol/light";
import { type BearerApi, bearerApi } from "./api.ts";
import { MESSAGE_CLICK, MESSAGE_ENDPOINT_CHANGED, MESSAGE_SYNC } from "./messages.ts";
import {
  activationKey,
  IndexedDbRecordStore,
  type NotificationRouting,
  type RecordStore,
  type RoutingRecord,
  SELECTED_KEY,
  type SelectedGateway,
  TAP_TTL_SECONDS,
  tapKey,
} from "./store.ts";
import { type NotificationTexts, resolveTexts, wakeBodyText } from "./texts.ts";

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
  focused?: boolean;
  visibilityState?: string;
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
/** The part of `Event` the listeners rely on (structural, so DOM and WebWorker events fit). */
export interface EventLike {
  readonly type: string;
}
export interface ServiceWorkerScopeLike {
  addEventListener(type: string, listener: (event: EventLike) => void): void;
  registration: {
    showNotification(title: string, options?: NotificationOptionsLike): Promise<void>;
    pushManager?: {
      subscribe(options: {
        userVisibleOnly: boolean;
        applicationServerKey?: ArrayBuffer | string | null;
      }): Promise<PushSubscriptionLike>;
      getSubscription(): Promise<PushSubscriptionLike | null>;
    };
  };
  clients: {
    matchAll(options?: {
      type?: string;
      includeUncontrolled?: boolean;
    }): Promise<readonly WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  location: { origin: string };
  fetch?: typeof fetch;
}

/** Fragment parameter carrying the tap id on a cold start (`#nostr-push-tap=<id>`). */
export const TAP_PARAM = "nostr-push-tap";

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
  /** Bound on the IndexedDB lookup done before showing (ms, default 1500). */
  storeTimeoutMs?: number;
  /** Bound on each network call made after showing (ms, default 8000). */
  networkTimeoutMs?: number;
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

const randomTapId = (): string => {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return base64urlEncode(b);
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
  const texts: NotificationTexts = resolveTexts(options.texts);
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const fetchFn = options.fetch ?? scope.fetch?.bind(scope) ?? globalThis.fetch.bind(globalThis);
  let storeInstance = options.store;
  const store = (): RecordStore => {
    storeInstance ??= new IndexedDbRecordStore();
    return storeInstance;
  };
  const report = (stage: string, e: unknown) => options.onError?.(stage, e);
  const renewInterval = options.renewIntervalSeconds ?? DAY;
  const storeTimeout = options.storeTimeoutMs ?? 1500;
  const networkTimeout = options.networkTimeoutMs ?? 8000;
  const api: BearerApi = bearerApi(fetchFn, networkTimeout);

  /** Resolves with `fallback` if `p` rejects or does not settle within `ms`. */
  const bounded = <T>(stage: string, p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        report(stage, new Error("timeout"));
        resolve(fallback);
      }, ms);
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          report(stage, e);
          resolve(fallback);
        },
      );
    });
  /** Network calls are bounded (and aborted where `AbortSignal.timeout` exists). */
  const net = <T>(stage: string, p: Promise<T>, fallback: T) =>
    bounded(stage, p, networkTimeout, fallback);
  const idb = <T>(stage: string, p: () => Promise<T>, fallback: T) =>
    bounded(stage, Promise.resolve().then(p), storeTimeout, fallback);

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
    const clients = await bounded<readonly WindowClientLike[]>(
      "clients",
      scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
      storeTimeout,
      [],
    );
    for (const c of clients) {
      try {
        c.postMessage(message);
      } catch (e) {
        report("clients", e);
      }
    }
  };

  /** Renews and records the result only if the record is still current with that token. */
  const renew = async (rec: RoutingRecord): Promise<boolean> => {
    const expiresAt = await net("renew", api.renew(rec.gateway, rec.sub, rec.token), undefined);
    if (expiresAt === undefined) {
      return false;
    }
    const at = now();
    await idb(
      "renew-store",
      () =>
        store().updateRecord(rec.gateway, rec.sub, rec.to, (cur) =>
          cur && !cur.retired && cur.token === rec.token
            ? { ...cur, expiresAt, lastRenewAt: at }
            : undefined,
        ),
      undefined,
    );
    return true;
  };

  interface Lookup {
    selected: SelectedGateway | undefined;
    rec: RoutingRecord | undefined;
  }

  const lookup = async (sub: string | undefined, to: string | undefined): Promise<Lookup> => {
    const selected = await store().getValue<SelectedGateway>(SELECTED_KEY);
    if (!sub || !to) {
      return { selected, rec: undefined };
    }
    // Routing (NIP-WP): only a record of the receiving gateway (the selected one, spec-notes
    // 7) may be matched or have its token used. Retired records of a previous gateway are
    // deleted by the page (`retryRetiredDeletes`), never from a push.
    const rec = selected ? await store().getRecord(selected.api, sub, to) : undefined;
    return { selected, rec };
  };

  /** Work done after the notification is visible; every step is bounded. */
  const afterShow = async (
    type: PayloadType,
    p: Record<string, unknown> | undefined,
    found: Lookup,
    sub: string | undefined,
    to: string | undefined,
    routing: NotificationRouting,
  ) => {
    const { selected, rec } = found;
    if (routing.tap) {
      await idb("tap-prune", () => pruneTaps(), undefined);
    }
    if (!rec) {
      const gateway = selected?.api;
      if (type === "activation" && gateway && sub && to) {
        // The code may beat the create response: keep it with its sub and to. Then look for
        // the record again: the page writes the record before it scans for codes, and this
        // writes the code before it looks for the record, so one of the two sees the other.
        const key = activationKey(gateway, sub, to);
        const code = p?.activation as string;
        const stored = await idb(
          "activation-store",
          () =>
            store()
              .setValue(key, { gateway, sub, to, code, receivedAt: now() })
              .then(() => true),
          false,
        );
        const late = stored
          ? await idb("activation-lookup", () => store().getRecord(gateway, sub, to), undefined)
          : undefined;
        if (late && !late.retired) {
          if (
            await net("activate", api.activate(late.gateway, late.sub, late.token, code), false)
          ) {
            await idb("activation-done", () => store().deleteValue(key), undefined);
          }
        }
      }
      if (to) {
        await postToClients({ type: MESSAGE_SYNC, to });
      }
      return;
    }
    if (rec.retired) {
      if (await net("retired-delete", api.remove(rec.gateway, rec.sub, rec.token), false)) {
        await idb(
          "retired-delete",
          () => store().deleteRecord(rec.gateway, rec.sub, rec.to),
          undefined,
        );
      }
      return;
    }
    switch (type) {
      case "activation": {
        const code = p?.activation as string;
        const ok = await net(
          "activate",
          api.activate(rec.gateway, rec.sub, rec.token, code),
          false,
        );
        if (!ok) {
          // Keep the code so the page retries it (resumePendingActivations).
          await idb(
            "activation-store",
            () =>
              store().setValue(activationKey(rec.gateway, rec.sub, rec.to), {
                gateway: rec.gateway,
                sub: rec.sub,
                to: rec.to,
                code,
                receivedAt: now(),
              }),
            undefined,
          );
        }
        return;
      }
      case "expiring": {
        await renew(rec);
        return;
      }
      case "event":
        if (routing.category && !texts.categoryTitles[routing.category]) {
          await postToClients({ type: MESSAGE_SYNC, to: rec.to });
        }
        break;
      case "wake":
      case "generic":
        await postToClients({ type: MESSAGE_SYNC, to: rec.to });
        break;
      default:
        break;
    }
    if (now() - (rec.lastRenewAt ?? rec.createdAt) >= renewInterval) {
      await renew(rec);
    }
  };

  /** Drops tap records older than their TTL (they are otherwise removed only on a cold tap). */
  const pruneTaps = async () => {
    for (const { key, value } of await store().listValues<{ shownAt?: number }>("tap\n")) {
      if (now() - (value.shownAt ?? 0) > TAP_TTL_SECONDS) {
        await store().deleteValue(key);
      }
    }
  };

  const handlePush = async (event: PushEventLike): Promise<void> => {
    let title = texts.genericTitle;
    let body = texts.genericBody;
    let routing: NotificationRouting = { gateway: null, sub: null, to: null, type: "generic" };
    let payload: unknown;
    try {
      payload = event.data?.json();
    } catch {
      payload = undefined;
    }
    const type = payloadType(payload);
    const p =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>)
        : undefined;
    const sub = typeof p?.sub === "string" ? p.sub : undefined;
    const to = typeof p?.to === "string" ? p.to : undefined;
    // The only work before showing: a bounded local lookup. On timeout, generic text.
    const found = await idb("lookup", () => lookup(type === "generic" ? undefined : sub, to), {
      selected: undefined,
      rec: undefined,
    } as Lookup);
    const rec = found.rec;
    try {
      if (rec && !rec.retired && p) {
        routing = {
          gateway: found.selected?.origin ?? null,
          api: rec.gateway,
          sub: rec.sub,
          to: rec.to,
          type,
        };
        switch (type) {
          case "event": {
            const ev = payload as EventPayload;
            routing = {
              ...routing,
              id: ev.id,
              kind: ev.kind,
              category: String(ev.category),
              ...(typeof ev.relay === "string" ? { relay: ev.relay } : {}),
              tap: randomTapId(),
            };
            const known = texts.categoryTitles[String(ev.category)];
            title = known ?? texts.genericTitle;
            // Other gateways, and older ones, may send the post's text as it was written.
            body =
              (known && typeof ev.preview === "string" && previewLine(ev.preview)) ||
              texts.genericBody;
            break;
          }
          case "wake":
            title = texts.wakeTitle;
            body = wakeBodyText(texts, typeof p.count === "number" ? p.count : undefined);
            break;
          case "activation":
            title = texts.activationTitle;
            body = texts.activationBody;
            break;
          case "expiring":
            title = texts.expiringTitle;
            body = texts.expiringBody;
            break;
          case "test":
            title = texts.testTitle;
            body = texts.testBody;
            break;
          default:
            break;
        }
      } else if (rec?.retired) {
        routing = { gateway: null, sub: rec.sub, to: rec.to, type: "generic" };
      }
    } catch (e) {
      report("push", e);
    }
    if (routing.tap) {
      // The cold-tap record must be committed before the notification can be clicked; if
      // the bounded write fails, the notification carries no tap id (a tap then just opens
      // the app, which syncs).
      const tap = routing.tap;
      const saved = await idb(
        "tap",
        () =>
          store()
            .setValue(tapKey(tap), { ...routing, shownAt: now() })
            .then(() => true),
        false,
      );
      if (!saved) {
        const { tap: _dropped, ...rest } = routing;
        routing = rest;
      }
    }
    try {
      await show(title, body, routing);
    } catch (e) {
      report("show", e);
    }
    try {
      await afterShow(type, p, found, sub, to, routing);
    } catch (e) {
      report("push", e);
    }
  };

  const pickClient = (clients: readonly WindowClientLike[]): WindowClientLike | undefined =>
    clients.find((c) => c.focused) ??
    clients.find((c) => c.visibilityState === "visible") ??
    clients[0];

  const handleNotificationClick = async (event: NotificationEventLike): Promise<void> => {
    event.notification.close();
    const data = event.notification.data as { nostrPush?: NotificationRouting } | null;
    const routing = data?.nostrPush;
    if (!routing) {
      return;
    }
    const clients = await bounded<readonly WindowClientLike[]>(
      "clients",
      scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
      storeTimeout,
      [],
    );
    const msg = { type: MESSAGE_CLICK, notification: routing };
    const client = pickClient(clients);
    if (client) {
      // Warm tap: the message carries the full routing, so the stored tap record is not
      // needed. Post and focus first (focus needs the click's user activation), then delete
      // it even if focus failed. The app must not call takeNotificationTap for warm clicks.
      client.postMessage(msg);
      try {
        await client.focus?.();
      } catch (e) {
        report("focus", e);
      }
      const tap = routing.tap;
      if (tap) {
        await idb("tap-delete", () => store().deleteValue(tapKey(tap)), undefined);
      }
      return;
    }
    // Cold tap: the full routing is in IndexedDB under the opaque tap id; the URL carries only
    // that id, in the fragment (never sent to the app server).
    const url = options.clickUrl
      ? options.clickUrl(routing)
      : (() => {
          const u = new URL("/", scope.location.origin);
          if (routing.tap) {
            u.hash = `${TAP_PARAM}=${routing.tap}`;
          }
          return u.toString();
        })();
    await scope.clients.openWindow(url);
  };

  const handleSubscriptionChange = async (event: PushSubscriptionChangeEventLike) => {
    const selected = await idb(
      "selected",
      () => store().getValue<SelectedGateway>(SELECTED_KEY),
      undefined,
    );
    if (!selected) {
      return;
    }
    let next = event.newSubscription ?? null;
    if (!next && scope.registration.pushManager) {
      const appKey = event.oldSubscription?.options?.applicationServerKey ?? null;
      next = await bounded(
        "resubscribe",
        scope.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        }),
        networkTimeout,
        null,
      );
    }
    // Newest first: with two records of one account, the newer one takes the endpoint and the
    // older one meets `409 endpoint_exists` below.
    const records = (await idb("list", () => store().listRecords(), [] as RoutingRecord[]))
      .filter((r) => r.gateway === selected.api && !r.retired)
      .sort((a, b) => b.createdAt - a.createdAt);
    const p256dh = keyB64(next?.getKey("p256dh"));
    const auth = keyB64(next?.getKey("auth"));
    const vapid = keyB64(next?.options?.applicationServerKey) ?? selected.vapidPublicKey;
    const body =
      next && p256dh && auth && vapid
        ? { endpoint: next.endpoint, keys: { p256dh, auth }, vapid_public_key: vapid }
        : undefined;
    const replace = (rec: RoutingRecord) =>
      body
        ? net("replace-endpoint", api.replaceEndpoint(rec.gateway, rec.sub, rec.token, body), {
            status: 0,
          } as { status: number; error?: string; id?: string })
        : Promise.resolve({ status: 0 } as { status: number; error?: string; id?: string });
    /** Records the outcome, only if the record kept the token used. */
    const settle = (rec: RoutingRecord, ok: boolean) =>
      idb(
        "replace-endpoint-store",
        () =>
          store().updateRecord(rec.gateway, rec.sub, rec.to, (cur) =>
            cur && !cur.retired && cur.token === rec.token
              ? ok && body
                ? {
                    ...cur,
                    endpointNeedsUpdate: false,
                    endpoint: body.endpoint,
                    vapidPublicKey: body.vapid_public_key,
                  }
                : { ...cur, endpointNeedsUpdate: true }
              : undefined,
          ),
        undefined,
      );
    /** Subscriptions that took the new endpoint during this event (PUT answered 200). */
    const took = new Set<string>();
    const key = (sub: string, to: string) => `${sub}\n${to}`;
    for (const r of records) {
      if (took.has(key(r.sub, r.to))) {
        continue;
      }
      const res = await replace(r);
      if (res.status === 409 && res.error === "endpoint_exists" && res.id !== undefined) {
        // The account already has the new endpoint under another subscription. Drop this one
        // only if this device holds a current record of the other AND that one takes the
        // endpoint with its own token now (proving it is live); otherwise keep this one
        // flagged so the page re-creates (create() then retires it).
        const other = res.id;
        let peerOk = took.has(key(other, r.to));
        if (!peerOk) {
          const peer = await idb(
            "endpoint-exists-peer",
            () => store().getRecord(r.gateway, other, r.to),
            undefined,
          );
          if (peer && !peer.retired) {
            peerOk = (await replace(peer)).status === 200;
            if (peerOk) {
              took.add(key(peer.sub, peer.to));
              await settle(peer, true);
            }
          }
        }
        if (peerOk) {
          if (await net("endpoint-exists-delete", api.remove(r.gateway, r.sub, r.token), false)) {
            await idb(
              "endpoint-exists-store",
              () => store().deleteRecord(r.gateway, r.sub, r.to),
              undefined,
            );
          } else {
            // Left to the page's retryRetiredDeletes.
            await idb(
              "endpoint-exists-store",
              () =>
                store().updateRecord(r.gateway, r.sub, r.to, (cur) =>
                  cur && cur.token === r.token ? { ...cur, retired: true } : undefined,
                ),
              undefined,
            );
          }
          continue;
        }
      }
      // Origin changes need NIP-98 and a missing subscription is re-created only in the
      // foreground: leave both to the page.
      const ok = res.status === 200;
      if (ok) {
        took.add(key(r.sub, r.to));
      }
      await settle(r, ok);
    }
    await postToClients({ type: MESSAGE_ENDPOINT_CHANGED });
  };

  return { handlePush, handleNotificationClick, handleSubscriptionChange };
};

/** Registers the handlers on a Service Worker global scope. */
export const installNostrPush = (
  scope: ServiceWorkerScopeLike,
  options: NostrPushWorkerOptions = {},
): NostrPushWorker => {
  const w = createNostrPushWorker(scope, options);
  const on = <E extends ExtendableEventLike>(type: string, handle: (e: E) => Promise<void>) =>
    scope.addEventListener(type, (event) => {
      const e = event as unknown as E;
      e.waitUntil(handle(e));
    });
  on<PushEventLike>("push", w.handlePush);
  on<NotificationEventLike>("notificationclick", w.handleNotificationClick);
  on<PushSubscriptionChangeEventLike>("pushsubscriptionchange", w.handleSubscriptionChange);
  return w;
};

export { notificationKey };
