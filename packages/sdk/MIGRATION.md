# Migrating from 0.1.0

Changes that need attention when upgrading `@nostr-push/sdk` and `@nostr-push/sw`. Ship both
packages from the same release: the page and the Service Worker share the routing records.
No IndexedDB schema change; records of 0.1.0 keep working.

Moving an app's own code on top of `NostrPushClient` to the managed API is a separate step:
see [From your own low-level code to the managed API](#from-your-own-low-level-code-to-the-managed-api).

## Behaviour changes

- **`record(id)` no longer filters by the active signer.** It returns the local record of that
  subscription at this gateway, of whichever account, and never calls `getPublicKey()`. The
  bearer operations (`remove`, `renew`, `rotateToken`, `updateLists`, `activate`, `test`,
  `suppress`, `diagnostics`, bearer `replaceEndpoint`) use it the same way. If you relied on
  `record(id)` returning `undefined` for another account's subscription, compare `record.to`.
- **`remove(id)` returns `"deleted" | "not_found"` and a NIP-98 `404` rejects.** With a local
  record the bearer token is used; a bearer `404` resolves `"not_found"` and drops the record.
  Without a record (or with `auth: "nip98"`) a `404` now throws `NostrPushError` (status 404),
  because it cannot tell "already gone" from "not this account's". A repeated `remove()` of the
  same id therefore rejects: catch the 404 if you call it twice.
- **`create()` retires the account's earlier records at the same gateway** and DELETEs them
  with their own tokens (best effort; leftovers go to `retryRetiredDeletes`). The ids are in the
  new `CreateResult.retired`. Records of 0.1.0 without an endpoint are retired too. Keeping two
  subscriptions of one account on one device and gateway is not supported: the Service Worker
  reads a single store, so a second store's subscription would get generic notifications and
  no activation or renew from the worker.
- **`replaceEndpoint()` throws `EndpointExistsError` on `409 endpoint_exists`.** It extends
  `NostrPushError`; read `existingId` and `removed`. It drops the stale
  subscription only after the locally known `existingId` takes the endpoint with its own token.
  With `removed: false`, call `create()` with
  the new endpoint. `reconcile({ subscription })` handles this itself.
- **`create()` resolves once the record is stored.** After the gateway accepted the create
  (the new token is the only working one, and it is stored), a failed follow-up step no longer
  rejects: the PATCH of a lost create's differences (or the read after its `409`) and lists
  re-sent after `413` are listed in the new `CreateResult.incomplete`
  (`{ stage: "settings", change, error }` or `{ stage: "lists", lists, error }`). Before, the
  call rejected although the record was already stored. Check `incomplete` where you relied on
  a rejection, and re-apply with `modify` / `updateLists` (a cancellation during these steps
  is reported there too). Errors before the gateway answered still reject. The same holds for
  `switchGateway`: an account whose lists failed after `413` is now in `created` (check
  `created[].result.incomplete`), no longer in `failed`.
- **`reconcile()` returns more.** `{ renewed, repaired, failed }` gains `failures` (id, stage,
  status, code, error), `removed` and `recreated`. `endpoint_exists` ids are not in `failed`.
  Code that compares the whole result with `toEqual` needs the three new fields.
- **`reconcile()` re-creates with the record's preferences.** After an unknown
  `endpoint_exists` it sends the replaced record's last known preferences (only those: relays,
  label and lists stay as the gateway has them) and PATCHes them onto an adopted subscription
  when they differ (one more NIP-98 signature; two if it was edited meanwhile). They are not
  carried when the adopted subscription's settings are newer: edited after its creation
  (`generation` > 1), or this device's own create whose response was lost (same `create_id`).
  Preferences the gateway refuses (`400 preference` / `too_many`) do not block the repair: the
  create is retried without them (a second signed POST). Each re-create is in `recreated` (`from`, `id`, `settings`,
  `preferences: "applied" | "kept" | "none" | "failed"`, `wanted`, `error`). Records written
  before this release have no preferences (`"none"`): the gateway's settings are left as they
  are, so re-apply the user's preferences with `modify`. Records gain them on the next
  `create`, `read`, `change` or `modify`.
- **The sender filter has no `none`** (NIP-WP dropped it: it meant "category off", the same as
  leaving the category out of `categories`). For builds of the managed API that had it:
  `setFrom` and `enable({ from })` with `"none"` throw `TypeError`; turn the category off with
  `setCategories` instead, and drop any "nobody" choice from the UI (see README, Sender filter).
  `state.gateway.fromValues` never lists `none`, also where an older gateway still advertises
  it. A `"none"` stored by an earlier build keeps its meaning when the state is loaded: the
  category leaves `desired.categories` (where no categories were chosen: from
  `applied.categories`, or from every public category if nothing is applied), the entry leaves
  `desired.from`, and an edit of the filter not yet accepted sends the categories too. A
  `"none"` an older gateway holds reads as the category off in `applied`, and the next edit
  replaces it (checking that category again turns it on). The reference gateway still accepts
  a `none` sent to it and stores the category as left out, but an earlier managed build does
  not send it once the gateway stops advertising it: its `setFrom` with `none` is `refused`
  (`notOffered`) and it drops a stored `none`, so its next categories edit or re-create turns
  that category on for everyone. Ship this release to apps before, or together with, the
  gateway upgrade.
- **Requests time out after 30 s** per attempt (`timeoutMs` on the client; NIP-98 signing is not
  timed). Set a larger `timeoutMs` if you used slow custom `fetch` functions.
- **VAPID keys are sent and stored unpadded.** A padded `vapidPublicKey` (or metadata key) is
  normalised; invalid base64url now throws before the request.
- **Warm notification taps delete the stored tap record.** The `nostr-push:click` message
  carries the full routing; do not call `takeNotificationTap` for warm clicks (it returns
  `undefined`). Cold taps (`#nostr-push-tap=<id>`): with a store that has `updateValue`,
  `takeNotificationTap` claims the record atomically, so of several tabs taking the same tap
  only one gets it (the others get `undefined`).

## Type changes

- `DEFAULT_TEXTS.wakeBody` (also on `self.nostrPushSW`) is now a string, not a function; call
  sites that invoked it must not. `NotificationTexts.wakeBody` accepts a string or a function,
  and `wakeBodyCount` (`"{count} new notifications"`) is new. Overriding `wakeBody` alone uses it
  for every count.
- `ServiceWorkerScopeLike`: `addEventListener` listeners take an `EventLike`,
  `clients.matchAll` returns a `readonly` array, and `pushManager.subscribe`'s
  `applicationServerKey` is `ArrayBuffer | string | null`. Custom scope objects written against
  the old shape may need the same changes; the real `ServiceWorkerGlobalScope` now fits
  without a cast.
- `BearerApi.replaceEndpoint` may return `id` (from `409 endpoint_exists`).
- `FromValue` (managed API) is `"all" | "follows"`; `GatewayInfo.fromValues` is `FromValue[]`
  (was `string[]`): code that tests it with `includes` on a `string` needs a narrower type.
- `@nostr-push/protocol`: `FROM_VALUES` is `["all", "follows"]`, and `FromValue` (so also
  `PreferencesInput.from` and `Preferences.from` of the low-level client) no longer has
  `"none"`; leave the category out of `categories` instead.
- `RoutingRecord` gains optional `endpoint`, `vapidPublicKey` and `preferences`.
- `CreateResult` gains `incomplete`; `ReconcileResult` gains `recreated`.

## New

`CreateIncomplete`, `ReconcileRecreate`, `hasWindowNostr()`, `EndpointExistsError`,
`SignerMismatchError` (a create whose NIP-98 event is signed by another account than the one it
resolved is refused before sending), `CallOptions` (`{ signal }` on every network method),
`timeoutMs` and `signal` client options, `reconcile({ pubkey, signal, vapidPublicKey })`,
`retryRetiredDeletes(store, fetch, { signal, timeoutMs })`, `switchGateway({ signal, timeoutMs })`,
and the re-exports `tapKey`, `TAP_TTL_SECONDS`, `NotificationRouting`.

Additive, optional parameters (existing calls are unchanged):

- `checkTappedEvent(routing, event, { fetchedFrom, approvedRelays, verify? })`: with `verify`
  (a `Verifier`) the signature is checked by it and the result is a promise; without it the
  call is synchronous and uses the built-in verifier as before.
- `bindSigner(signer, account, activeAccount?, { verify? })`: signed events are checked with
  `verify` (default: the built-in verifier).

New entry points: `@nostr-push/sdk/verify` (`verifyEvent`, the built-in `Verifier`),
`@nostr-push/sdk/manager` and `@nostr-push/sdk/manager/core` (the managed API, see the
README), `@nostr-push/sdk/nostr-login` (`trackNostrLogin`). New in the main entry: `Verifier`,
`checkTappedEventWith`, `bindSignerWith`, `tapTarget`, the fetch helpers (`EventFetcher`,
`builtinFetcher`, `queryVerified`, `verifyFetched`, `normalizeRelays`, `nip65ReadRelays`,
`nip11Url`, `confirmAttachedRelays`, `nip11Fetch`), and `ndkFetcher`, `nostrToolsFetcher`,
`rxNostrFetcher` in the adapter entries.

Managed API changes since its first preview (additive; an exhaustive `switch` over a
widened union needs the new value):

- `PushState.signer` gains `"pending"`: until `presence.whenReady()` resolved or its 10 s bound
  passed.
- `setAccount` accepts `undefined`: the account is unknown again (as before the first call).
- `PushState.busy` gains `"loadGateway"`: `start()` (or a reload after another tab moved the
  device) fetches the gateway's metadata; a failure is in `lastOutcome`.
- A `RelaySource` function is called as `(account, { signal })`; `signal` aborts once
  `tapTimeouts.relays` passed or on `dispose()`. One-argument functions keep working.
- `/manager` and `/manager/core` export `PUBLIC_CATEGORIES` and `isPublicCategory`.
- `PushState.deviceGateway`: the origin of the gateway with live registrations on this device,
  loaded or not (`setGateway(state.deviceGateway)` retries a failed load).
- `PushState.lastOutcome.op`: the name of the operation that failed, as in the `log` line
  (`loadGateway` for the gateway load of `start()`).
- Private mutes: `setPrivateMutes(tags, ack?)`, `PRIVATE_MUTES_STATEMENTS`, and the new
  required fields `PushState.privateMutes`, `ListsState.encryptedMutes` and
  `GatewayInfo.privateMutes` (objects built by hand in tests, e.g. a mocked state, need them);
  the outcome details `notOptedIn`, `tooLarge` and `noNip44`. In the low-level API,
  `SwitchAccount.privateMutes` and the `Loss` type `"privateMutes"`.

- `optIn: optInCategories(...)` of `/manager/core` and `/nip9a` (`zap`, `quote`, `post`; see the README's
  "Zaps, quotes and posts of chosen people"), with `updateAuthors` and `GatewayInfo.optIn`. Without the
  option nothing is sent or shown that was not before. In the low-level API: `optInOffered`,
  `updateAuthors`, `checkTappedPost`, and `NostrPushClient.request`, which `updateAuthors` uses.

Managed API behaviour an app can observe after upgrading from the preview:

- Operations that may sign (`setCategories`, `setDm`, `refresh`, `repair`, `withClient`) first
  wait (at most 10 s) for `presence.whenReady()`; before, they signed at once and ended
  `signerUnavailable` while the signer library was still starting. An account change during
  that wait refuses the operation (`accountMismatch`), and so does a disable of the account,
  also when another tab turned it on again (`cancelled`); nothing is sent either way.
- A DM consent is dropped when another gateway is selected (`desired.dm` becomes `false`).
- A tap for another account ends as `otherAccount` after a 1 s grace while another known
  account is active, instead of after the whole `tapTimeouts.account`.
- Right after an upgrade from low-level code, a registration with DM shows
  `attention: "pending"` (`desired.dm: false`, `applied.dm: true`): DM is not taken over as
  consented, so ask again.
- `setGateway` selects the gateway only when the whole call succeeds; before, a failed account
  check or Service Worker wait left the new gateway selected.
- An origin that serves no gateway metadata (`404`, a web page, JSON without a `version`) is
  `refused` with detail `notAGateway` (action `none`) in `setGateway` and the load at `start()`;
  before, a `404` was `needsRepair` (action `repair`) and a page `gatewayUnsupported`. The same
  `classifyError` change applies to low-level code: an `UnsupportedGatewayError` without a
  `version` is `notAGateway`.

`@nostr-push/sdk/testing` (new, only for tests): fakes of the gateway, signer, relays and browser
APIs, `createTestPush()`, and the contract suites `recordStoreContract` and
`eventFetcherContract` (see the README's "Testing"). Nothing else imports it.
Since the preview, `FakeGateway` has `down` (an outage: every request fails as a network error
until it is set back), the `privateMutes` option (private mutes with a decrypt function the test
passes) and records metadata reads (`GET /.well-known/nostr-push.json`) in
`seen`: a test that counts `seen` entries filters them out by `path`.

The peer ranges are unchanged (`@nostr-dev-kit/ndk >= 2.10`, `nostr-tools >= 2.7`,
`rx-nostr >= 3`). The new fetchers need newer versions; on older ones they find nothing, or a
forged copy can hide the event (fail-closed), and no version sends a REQ to a relay other than
the approved ones: `ndkFetcher` NDK >= 2.17.1 (up to 2.13.0 nothing is sent, 2.13.1-2.15 return
nothing, 2.16 drops the genuine copy after a forged one), `rxNostrFetcher` rx-nostr >= 3.4.0
(`use(req, { on: { relays } })`; before it the approved relays are asked, and 3.0.0-3.3.0 find
nothing while 3.3.1-3.3.4 may),
`nostrToolsFetcher` nostr-tools >= 2.12.0 (`subscribeEose`). `ndkSigner`'s `nip44` needs
NDK >= 2.10.1 (`NDKNip46Signer`: >= 2.11.1): older ones encrypt with NIP-04 whatever the
scheme, and `nip44.encrypt` now rejects there instead of returning that. See the README's "Library versions". A fetcher skips an approved relay whose
URL its library would rewrite into another endpoint (README "Relay URL forms").

## From your own low-level code to the managed API

An app that drives `NostrPushClient` itself (its own enable and disable flows, locks, upkeep,
tap handling) can replace that layer with `createNostrPush()` (README "Managed API"). Users who
already turned notifications on stay on: nothing has to be registered again.

### What to delete

- Enable, disable and edit flows, their lock (the manager uses the Web Lock `nostr-push`) and
  any epoch or "operation in progress" bookkeeping. While old and new tabs overlap during the
  update they take different locks, and the manager does not see what the old code does: a
  turn-off in a still-open old tab leaves the manager `on`, and its `repair()` (or
  `upkeep.autoRepair`) re-creates the subscription the user removed. Ask users to reload open
  tabs after the update (for example when your Service Worker reports a new version), and
  turn on `autoRepair` only in a release after the overlap.
- Signer wrappers (`bindSigner`, `neverSigner`, signer readiness flags): use `signer`,
  `presence` (`trackNostrLogin` for nostr-login) and `setAccount`.
- Start-up and visibility upkeep (`reconcile`, `resumePendingActivations`,
  `retryRetiredDeletes`, endpoint-change handling), and the error mapping to reasons: keep only
  the texts, keyed by the outcome's `reason` / `action` / `detail`.
- Your stored "enabled" flag and preferences, and the cross-tab refresh (storage events, your
  own `BroadcastChannel`).
- The Service Worker message filter (`isNostrPushMessage` from `@nostr-push/sw/messages`) and
  the cold-tap code (`tapIdFromHash`, `takeNotificationTap`, fetching, `checkTappedEvent`).

What stays: the click handler that maps a `NotificationClick` to a route, the texts, your relay
settings (pass them as `relays`: authoritative, an array or `(account, { signal }) => relays`),
the router's fragment clean-up (`clearTapFragment`), and the Service Worker's options
(`clickUrl`, `texts`, `icon`).

### Existing registrations (bootstrap)

Keep the store: the manager reads what your code wrote in the shared `IndexedDbRecordStore`
(routing records and the selected gateway). On its first run, with no manager state yet, every
account with a live record at the selected gateway becomes `on` with that subscription, without
a request or a prompt. Apps never write the manager's keys.

- `desired` comes from the record's stored preferences (records written by `create`, `read`,
  `change` or `modify` of 0.1.x since they kept preferences). A record without them shows
  `status: "on"` with `desired: null` and `applied: null` until `refresh()` reads the gateway:
  offer a "Load settings" button (it may ask the signer; `refresh({ interactive: false })` needs
  a `silent` signer).
- DM is never taken over as consented: a record with DM shows `desired.dm: false`,
  `applied.dm: true` and `attention: "pending"`. Show the DM statements again (the token is
  made when they are shown) and pass that token to `setDm` when the user agrees to keep DM;
  otherwise the next edit or `repair()` turns it off (README "Recipes" show this prompt).
- An edit your code had not got accepted by the gateway yet (your own "pending" flag) is not
  carried over: for an account that is `on`, the record's preferences win.

### One-time import of stored preferences

For an account that is `off` on this device (the user chose categories, then never turned on,
or turned off), import the categories your app stored once, locally (no request), then delete
your key once the import succeeded: a refused import (for example `accountMismatch` after an
account switch during the signer wait) keeps the key and runs again on the next load. Unknown
values and `dm` are dropped: DM consent is never imported.

```ts
// file: legacy-import.ts
import { isPublicCategory, type NostrPush } from "@nostr-push/sdk/manager";

/** Call after `start()` and `setAccount(account)`; remove once your users have updated. */
export async function importLegacyPrefs(push: NostrPush, account: string): Promise<void> {
  const key = `myapp:pushPrefs:${account}`; // your app's earlier storage
  const raw = localStorage.getItem(key);
  const { state } = push;
  if (raw === null || state.account !== account || state.status === "loading") {
    return;
  }
  if (state.status === "off" && state.desired === null) {
    let stored: unknown;
    try {
      stored = (JSON.parse(raw) as { categories?: unknown }).categories;
    } catch {
      stored = undefined;
    }
    if (Array.isArray(stored)) {
      const r = await push.setCategories(stored.filter(isPublicCategory));
      if (!r.ok) {
        return; // keep the key: the next load tries again
      }
    }
  }
  localStorage.removeItem(key);
}
```
