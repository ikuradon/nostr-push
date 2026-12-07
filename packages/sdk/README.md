# @nostr-push/sdk

Library-agnostic client SDK for [NIP-WP](../../spec/NIP-WP.md) push gateways. No Nostr
library dependency: it needs a NIP-07-shaped signer (`getPublicKey`, `signEvent`, optional
`nip44.encrypt`), defaulting to `window.nostr`.

```ts
import { IndexedDbRecordStore, NostrPushClient, subscribeWithKey } from "@nostr-push/sdk";

const client = new NostrPushClient({ gateway: "https://push.example.com", store: new IndexedDbRecordStore() });
const meta = await client.metadata(true); // re-read on start
const registration = await navigator.serviceWorker.ready;
const { subscription } = await subscribeWithKey(registration.pushManager, meta.vapid_public_key);
const { settings } = await client.create({ subscription, preferences: { categories: ["reply", "mention"] } });
```

Adapters (separate entry points, optional peer dependencies):

| Library | Import |
| --- | --- |
| NDK | `import { ndkSigner } from "@nostr-push/sdk/ndk"` — `ndkSigner(ndk.signer)` |
| nostr-tools | `import { nostrToolsSigner } from "@nostr-push/sdk/nostr-tools"` — `nostrToolsSigner(secretKey)` |
| rx-nostr | `import { rxNostrSigner } from "@nostr-push/sdk/rx-nostr"` — `rxNostrSigner(seckeySigner(sk))` |

What the client implements:

- Create / re-create: `create_id` persisted before sending and reused for a retried create;
  on `200` the stored settings are adopted, and differences are PATCHed automatically only
  when the returned `create_id` is the one sent and `generation` is `1` (`409` → adopt).
  `413` → retry without `lists`, then bearer `POST /lists` per list. `401` → re-sign once.
  Once the gateway accepted the create and the record is stored, `create` resolves: a failed
  PATCH (or read after its `409`) or a list not delivered is listed in
  `CreateResult.incomplete` (`stage`, the `change` or `lists`, `error`) for the app to retry.
- `change` (PATCH with `generation`), `modify` (read, merge, retry on `409 generation`),
  `list`, `read`, `remove`, `renew` (never for a retired record), `replaceEndpoint`
  (bearer, NIP-98 on `origin_change_requires_nip98`), `updateLists`, `activate`, `test`,
  `suppress`, `rotateToken`, `diagnostics`, `resumePendingActivations`, and `reconcile()`
  (start-up upkeep: early activation codes, due renewals, endpoint repair; per-record
  `failures` with stage, status and code; re-creates in `recreated`).
- Records keep the subscription's last known preferences (from `create`, `read`, `change`,
  `modify`). When `reconcile` re-creates after an unknown `endpoint_exists`, it sends them and
  PATCHes them onto an adopted subscription (a `200` re-create ignores the body); only
  preferences are carried. `recreated[].preferences` is `"applied"`, `"kept"` (the adopted
  subscription's settings are newer), `"none"` (an older record without them: re-apply with
  `modify`) or `"failed"` (`error`; `wanted` holds them).
- Bearer operations (`remove`, `renew`, `rotateToken`, `updateLists`, `activate`, `test`,
  `suppress`, `diagnostics`, bearer `replaceEndpoint`, `record`) find the record by gateway
  and subscription id, of whichever account, and never call the signer. `remove` returns
  `"deleted"` or `"not_found"` (bearer `404`); a NIP-98 `404` throws.
- One device, one endpoint: `create` retires the account's earlier records at that gateway
  (`CreateResult.retired`) and DELETEs them with their own tokens, best effort. Records keep
  the endpoint and VAPID key (unpadded base64url).
- `replaceEndpoint` answered `409 endpoint_exists` throws `EndpointExistsError`
  (`existingId`, `removed`): the replaced subscription is dropped only when this device holds
  a record of `existingId` and that subscription takes the same endpoint with its own token
  (so it is live); otherwise it is kept flagged, and `create()` with the new endpoint
  resolves it (`reconcile({ subscription })` does this itself).
- Timeouts and cancellation: `timeoutMs` (default 30 s per attempt, NIP-98 signing not timed)
  and `signal` on the client, `{ signal }` on every network method, and both on
  `retryRetiredDeletes(store, fetch, opts)` and `switchGateway`.
- `hasWindowNostr()` tells whether `window.nostr` exists without calling it (`getPublicKey`
  may open a login UI); `reconcile({ pubkey })` skips the signer when the app knows the
  account.
- Cold taps: `tapIdFromHash(location.hash)`, `takeNotificationTap(store, id)`, then fetch the
  event by `id` from approved relays and `checkTappedEvent(tap, event, {fetchedFrom,
  approvedRelays})` before any in-app use. Warm taps arrive as a `nostr-push:click` message
  with the full routing; the worker has already deleted the tap record, so do not call
  `takeNotificationTap` for them. `tapKey`, `TAP_TTL_SECONDS` and `NotificationRouting` are
  exported.
- `create` stores the selected gateway before sending, so an activation push that beats the
  create response is kept and posted once the response arrives.
- Routing records `(gateway api, sub, to) → token, retired` in a `RecordStore`
  (`IndexedDbRecordStore` is shared with the Service Worker; `MemoryRecordStore` for tests).
- `switchGateway`: uncoordinated switch per GUIDE §5 (metadata/version, access probe and
  losses confirmed before the endpoint is released, new endpoint, creates with the client's
  own settings and lists, retire + best-effort bearer DELETE at the old gateway;
  `retryRetiredDeletes` on later starts). NIP-9A republishing (step 5) arrives with stage 2.

Helpers for code built on the client:

- `bindSigner(signer, account, activeAccount?)` keeps an operation on one account: the key and
  every signed event are checked (`SignerMismatchError`), and the signer's own errors become
  `SignerUnavailableError`. `neverSigner(account)` is for background work: it answers
  `getPublicKey` and throws `NeedsSignerError` instead of signing, so nothing prompts.
- `classifyError(error)` turns an error into `{ ok: false, reason, action, ... }` (type
  `Outcome`; build your own with `ok` and `fail`). `safeSummary(outcome)` is a log-safe line
  such as `refused gateway 429 limit` (a `detail` is printed only when it is one of the SDK's
  own codes, `OUTCOME_DETAILS`); do not log `cause`. A plain `TypeError` counts as a
  network failure because `fetch` throws one.
- `RecordStore.updateValue?(key, fn)` is an atomic read-modify-write of a stored value, with a
  synchronous `fn` (`undefined` writes nothing). The shipped stores implement it.

Upgrading from 0.1.0: see [MIGRATION.md](MIGRATION.md).

Not yet: NIP-9A `kind:30390` publishing, private mutes UI, Web Component / drop-in script.
