# @nostr-push/sw

Dependency-free Service Worker module for [NIP-WP](../../spec/NIP-WP.md).

```js
// Classic worker
importScripts("/nostr-push-sw.js"); // copy from @nostr-push/sw/dist/nostr-push-sw.js
self.nostrPushSW.installNostrPush(self, { icon: "/icon.png" });
```

```js
// Module worker / bundler
import { installNostrPush } from "@nostr-push/sw";
installNostrPush(self, { icon: "/icon.png" });
```

Behaviour:

- **push**: every push shows a notification (even offline, even on errors). The only work
  before showing is a bounded IndexedDB lookup (`storeTimeoutMs`, default 1.5 s; on timeout
  generic text). Network work (activation, renew, retired deletes) runs after the
  notification is visible, each call bounded by `networkTimeoutMs` (default 8 s). The gateway is
  the one selected for this origin's endpoint; a payload is routed only when a local record
  `(gateway, sub, to)` exists, otherwise generic text and no token. Type order per the NIP:
  `activation` (posted with the record's token; kept for the page to retry if that fails or
  if the create has not returned yet), `expiring` (bearer renew of the current subscription), `wake` (generic + `sync` message to
  open windows), `test`, event (title by category, `preview` as one line of plain text: without control
  characters, and a `nostr:` reference as `@npub1abc…`; `previewLine` of `@nostr-push/protocol`). Unknown `v`,
  missing `id` or unknown category → generic text and a sync. A push for a retired record
  of the selected gateway deletes that subscription with its own token; records of other
  gateways are never matched and their tokens never used. Tags are a hash of gateway origin, `sub`,
  `to` and event id (or push type). The current subscription is also renewed at most once a
  day from push traffic.
- **notificationclick**: posts `{type: "nostr-push:click", notification}` to the focused (or
  visible, or first) open window, focuses it, then deletes the stored tap record (the
  message carries the full routing). Otherwise it opens `/#nostr-push-tap=<id>`
  (configurable): the full routing (gateway, `sub`, `to`, `id`, `kind`, `category`) is kept
  in IndexedDB under that opaque id, written before the notification is shown (if that
  bounded write fails, the notification carries no tap id and a cold tap just opens the
  app), pruned after 7 days, read with the SDK's `takeNotificationTap`, and the
  fetched event is checked with `checkTappedEvent`. Nothing identifying is put in the URL.
- **pushsubscriptionchange**: bearer `PUT /endpoint` for every current record, newest first,
  storing the new endpoint and VAPID key on success; failures (origin change needing NIP-98,
  `404`, network) set `endpointNeedsUpdate` for the page. On `409 endpoint_exists` the record
  is deleted with its own token (retired if that fails) only when this device holds a current
  record of the other subscription and that one takes the new endpoint with its own token
  (bearer `PUT` answered `200`); otherwise it is kept with `endpointNeedsUpdate`.
  Record writes are conditional (one IndexedDB transaction, only if the record still has the
  token used), so a concurrent token rotation or retirement is never undone.

Pages can tell the worker's messages (`nostr-push:sync`, `nostr-push:click`,
`nostr-push:endpoint-changed`) from their own with `isNostrPushMessage(event.data)`. It and the
`MESSAGE_*` constants are also in `@nostr-push/sw/messages`, which has no dependencies:

```js
import { isNostrPushMessage, MESSAGE_CLICK } from "@nostr-push/sw/messages";
```

The stores have `updateValue(key, fn)`, an atomic read-modify-write of one value (`fn` must be
synchronous; returning `undefined` writes nothing).

Options: `store`, `fetch`, `texts`, `icon`, `badge`, `clickUrl`, `renewIntervalSeconds`,
`storeTimeoutMs`, `networkTimeoutMs`, `onError`.

`texts` are plain strings, so they can be loaded from JSON. `wakeBody` is used for a wake push
with no count or a count of 1, `wakeBodyCount` (`{count}` is replaced) above 1; overriding
`wakeBody` alone uses it for every count. A function `wakeBody(count)` still works.
`categoryTitles` replaces the titles of all categories at once. A category without one shows
`genericTitle` and `genericBody`: that is so for `quote` and `post` until you name them (they come only
to a site that [asks for them](../sdk/README.md#zaps-quotes-and-posts-of-chosen-people)).

```js
// push-texts.ja.json: {"wakeTitle": "新しい通知", "wakeBody": "アプリを開いてください", "wakeBodyCount": "新着 {count} 件"}
import texts from "./push-texts.ja.json" with { type: "json" };
installNostrPush(self, { texts });
```

`installNostrPush(self)` type-checks against lib `webworker`'s `ServiceWorkerGlobalScope`
without a cast.
