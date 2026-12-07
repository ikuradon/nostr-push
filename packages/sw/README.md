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

- **push**: every push shows a notification (even offline, even on errors). The gateway is
  the one selected for this origin's endpoint; a payload is routed only when a local record
  `(gateway, sub, to)` exists, otherwise generic text and no token. Type order per the NIP:
  `activation` (posted with the record's token, or kept until the create returns),
  `expiring` (bearer renew of the current subscription), `wake` (generic + `sync` message to
  open windows), `test`, event (title by category, `preview` as plain text). Unknown `v`,
  missing `id` or unknown category → generic text and a sync. A push for a retired record
  deletes that subscription with its own token. Tags are a hash of gateway origin, `sub`,
  `to` and event id (or push type). The current subscription is also renewed at most once a
  day from push traffic.
- **notificationclick**: posts `{type: "nostr-push:click", notification}` to an open window
  and focuses it, or opens `/?nostr-push-to=<to>&nostr-push-event=<id>` (configurable).
- **pushsubscriptionchange**: bearer `PUT /endpoint` for every current record; failures
  (origin change needing NIP-98, `404`, network) set `endpointNeedsUpdate` for the page.

Options: `store`, `fetch`, `texts`, `icon`, `badge`, `clickUrl`, `renewIntervalSeconds`, `onError`.
