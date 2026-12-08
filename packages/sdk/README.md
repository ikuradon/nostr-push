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
| NDK | `import { ndkSigner, ndkFetcher } from "@nostr-push/sdk/ndk"` — `ndkSigner(ndk.signer)`, `ndkFetcher(ndk)` (after `ndk.connect()`) |
| nostr-tools | `import { nostrToolsSigner, nostrToolsFetcher } from "@nostr-push/sdk/nostr-tools"` — `nostrToolsSigner(secretKey)`, `nostrToolsFetcher(pool?)` |
| rx-nostr | `import { rxNostrSigner, rxNostrFetcher } from "@nostr-push/sdk/rx-nostr"` — `rxNostrSigner(seckeySigner(sk))`, `rxNostrFetcher(rxNostr)` |
| nostr-login | `import { trackNostrLogin } from "@nostr-push/sdk/nostr-login"` — signer presence for the manager (`presence: trackNostrLogin()`), from its `nlAuth` events; imports nothing |

A fetcher (`EventFetcher`) only fetches: it queries the relays it is given and reports each
candidate with the relay it came from. The SDK checks every candidate itself (relay asked,
shape, recomputed id, filter, then the signature), so a library's own verification may be off.
`builtinFetcher()` is a plain-WebSocket one (REQ / EOSE / CLOSE, a bounded number of sockets,
no NIP-42 AUTH: a relay that requires it is skipped).

Relay URL forms: an event counts as coming from an approved relay only when the URL the
fetcher reports is that relay (after the SDK's normalisation). NIP-WP keeps a relay URL's path
and query byte for byte, while a browser parses a URL before connecting (dot segments
resolved, `\` turned into `/`, some characters percent-encoded), so a relay whose URL the
browser would change names an endpoint it cannot reach as is: `queryVerified` (and so the
manager) never queries it, whatever the fetcher. `builtinFetcher` connects to the URL it was
asked for. The libraries connect to their own form of a URL: NDK adds a `/` after a path or a
query, nostr-tools drops a `/` at the end of a path, sorts the query and merges `//`, rx-nostr
drops a `/` at the end of a path, sorts and decodes the query and drops a `.` after the host.
When that form is another endpoint under the SDK's rules, `ndkFetcher`, `nostrToolsFetcher`
and `rxNostrFetcher` skip the relay (no connection, no REQ; nothing is found there) and report
each event with the URL the library actually used. To use such a relay through an adapter,
approve it in the library's form (e.g. `wss://r.example/nostr/` for NDK, `wss://r.example/nostr`
for nostr-tools and rx-nostr), or use the built-in fetcher.

Library versions: the peer ranges are wider than some adapters need. The fetchers need newer
versions. On an older one they find nothing, or a forged copy can hide the event (fail-closed;
no event is accepted unverified). No version in the peer range sends a REQ to a relay other
than the approved ones:

| Adapter | Needs | Older versions |
| --- | --- | --- |
| `ndkFetcher` | NDK ≥ 2.17.1 | up to 2.13.0 `relayUrls` is ignored: the subscription is never started (nothing sent); 2.13.1 to 2.15 ask the approved relay but return nothing; 2.16 drops the genuine copy after a forged one |
| `ndkSigner` (`nip44`) | NDK ≥ 2.10.1; `NDKNip46Signer` ≥ 2.11.1 | these `encrypt` methods ignore the scheme and use NIP-04: `nip44.encrypt` rejects (NIP-04 output is never returned) |
| `rxNostrFetcher` | rx-nostr ≥ 3.4.0 | before 3.4 `use()` has no `on: { relays }`; the older `relays` option is passed too, so the approved relays are asked: 3.0.0 to 3.3.0 end the query before their events arrive (nothing found); 3.3.1 to 3.3.4 may return them |
| `nostrToolsFetcher` | nostr-tools ≥ 2.12.0 | `subscribeEose` is missing before 2.12: nothing is sent |

`ndkFetcher` also keeps two NDK features out of its subscriptions, on every version: the pool
monitor (it adds relays that connect while a subscription is open, whatever its relay set) and
the outbox model's lookup of a filter's authors on the outbox relays. Neither sends the filter
(the tapped event id, the account's pubkey) to a relay that is not approved.

**Signature verification** is injectable (`Verifier = (event) => boolean | Promise<boolean>`;
anything but `true`, a throw or a rejection means invalid). `verifyEvent` from
`@nostr-push/sdk/verify` is the built-in one; pass your library's to avoid bundling a second
copy of the curve code. The SDK still recomputes the id and does every other check itself.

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
  event by `id` from approved relays (`queryVerified(fetcher, { ids: [id] }, relays,
  { verify, timeoutMs, first: true })`) and `checkTappedEvent(tap, event, {fetchedFrom,
  approvedRelays})` before any in-app use (with `verify` in the options it uses that verifier
  and returns a promise; `tapTarget(event, category)` gives the event to open). Warm taps arrive as a `nostr-push:click` message
  with the full routing; the worker has already deleted the tap record, so do not call
  `takeNotificationTap` for them. With a store that has `updateValue` (both shipped stores)
  `takeNotificationTap` claims the record atomically, so when several tabs take the same tap
  only one gets it. `tapKey`, `TAP_TTL_SECONDS` and `NotificationRouting` are exported.
- `create` stores the selected gateway before sending, so an activation push that beats the
  create response is kept and posted once the response arrives.
- Routing records `(gateway api, sub, to) → token, retired` in a `RecordStore`
  (`IndexedDbRecordStore` is shared with the Service Worker; `MemoryRecordStore` for tests).
- `switchGateway`: uncoordinated switch per GUIDE §5 (metadata/version, access probe and
  losses confirmed before the endpoint is released, new endpoint, creates with the client's
  own settings and lists, retire + best-effort bearer DELETE at the old gateway;
  `retryRetiredDeletes` on later starts). NIP-9A republishing (step 5) arrives with stage 2.

Helpers for code built on the client:

- `bindSigner(signer, account, activeAccount?, { verify? })` keeps an operation on one
  account: the key and every signed event are checked (`SignerMismatchError`; signatures with
  `verify`, default the built-in verifier), and the signer's own errors become
  `SignerUnavailableError` (also a `verify` that rejects with a `TimeoutError`, with
  `detail: "verifierTimeout"`). `neverSigner(account)` is for background work: it answers
  `getPublicKey` and throws `NeedsSignerError` instead of signing, so nothing prompts.
- `classifyError(error)` turns an error into `{ ok: false, reason, action, ... }` (type
  `Outcome`; build your own with `ok` and `fail`). `safeSummary(outcome)` is a log-safe line
  such as `refused gateway 429 limit` (a `detail` is printed only when it is one of the SDK's
  own codes, `OUTCOME_DETAILS`); do not log `cause`. A plain `TypeError` counts as a
  network failure because `fetch` throws one.
- `RecordStore.updateValue?(key, fn)` is an atomic read-modify-write of a stored value, with a
  synchronous `fn` (`undefined` writes nothing). The shipped stores implement it.

## Managed API (`@nostr-push/sdk/manager`)

`createNostrPush()` does what every app otherwise writes on top of `NostrPushClient`: it keeps
the device's registrations in step with the user's choice, across tabs and accounts, and
reports typed outcomes instead of throwing. No extra dependency, no framework code.

```ts
import { createNostrPush, DM_CONSENT_STATEMENTS } from "@nostr-push/sdk/manager";

const push = createNostrPush({ gateway: "https://push.example.com" });
push.subscribe((state) => render(state)); // Svelte store contract; React: useSyncExternalStore(push.subscribe, push.getSnapshot)
await push.start(); // prompt-free upkeep and listeners; nothing runs before this
await push.setAccount(pubkeyHex); // null when signed out, undefined while not known

// In the click handler (permission prompt and subscribe follow the tap):
const result = await push.enable({ categories: ["reply", "mention"] });
if (!result.ok) showError(result.reason, result.action);
```

- **State** (`push.state`, immutable, a new object only on change): `status`
  (`loading` / `noAccount` / `off` / `on`), `desired` and `applied` (categories and `dm`),
  `attention` (`repair`: call `repair()` from the UI; `pending`: a change the gateway has not
  accepted yet; `permission`), `busy` (`loadGateway` while `start()` fetches the gateway's
  metadata; a failure is then in `lastOutcome`, and `setGateway(origin)` retries), `lastOutcome`,
  `gateway`, `permission`, `signer`
  (`silent` / `interactive` / `none` / `unknown` from `presence`, and `pending` until
  `presence.whenReady()` resolved or 10 s passed: disable the "Turn on" button meanwhile),
  `otherAccounts`.
- **Operations** resolve to an `Outcome` (`{ ok: true, value }` or `{ ok: false, reason,
  action, detail?, gateway?, retryAfter? }`); only programmer errors throw (bad arguments,
  `"dm"` in `categories`, a store without `updateValue`, use after `dispose()`). `enable`,
  `disable`, `setCategories`, `setDm`, `refresh`, `repair`, `sendTest`, `updateLists`,
  `setGateway` (the "Load" button; `refused`/`gatewayInUse` while another gateway has live
  registrations, checked again right before it selects; it becomes `state.gateway` only when the whole call succeeds; the same origin
  again reloads its metadata, also while registrations exist) and `withClient(fn)` (the bound `NostrPushClient` under the lock; once the
  account changes, every request of that client is refused, bearer ones included).
- **Turning off** is always `disable()`. Do not delete the current subscription through
  `withClient`: the account stays `on` in the manager's state, so `repair()` (and
  `upkeep.autoRepair`) re-creates it. `disable()` also finishes later if the page closes
  before its cleanup ran (the next `start()` takes the registrations down).
- **Edits** send only what the user changed: `setCategories` and `setDm` PATCH those fields
  and keep the rest as the gateway holds it; `enable()` without input while `on` sends
  nothing. A change the gateway did not accept stays `pending` until the next edit or
  `repair()`; `refresh()` and `autoRepair` never apply it.
- **Accounts**: `setAccount` is the only source of the logged-in account. It takes a lowercase
  hex pubkey (decode `npub` yourself; anything else throws `TypeError`), `null` when signed out
  (registrations are kept; a tap for an account then ends as `otherAccount` once
  `tapTimeouts.account` passed) or `undefined` while the account is not known, for example
  until the app's settings have loaded (`status: "loading"`; taps wait for their account, as
  before the first call). Do not pass `null` for "not loaded yet". Every signer call is
  bound to the operation's account (`accountMismatch`, nothing sent) and bounded by
  `signTimeoutMs` (`signerUnavailable`). The same bound applies to the `verifier` checking a
  signed NIP-98 event: one that does not answer is `signerUnavailable` with detail
  `verifierTimeout` (nothing sent). In an operation that signs (`enable`, `setCategories`,
  `setDm`, `refresh`, `repair`, `withClient`), every request after an account change is refused
  (`accountMismatch`), bearer ones included (for example the follow-ups of a create, or
  `suppress`, `updateLists` and `test` in `withClient`). `sendTest()` and `updateLists()` use
  only the stored token of the account that was active when they started and are not
  re-checked. Background work
  (`start`, visibility and online triggers, Service Worker messages) never calls the signer: a
  step that needs it sets `attention: "repair"`. `presence` tells whether the signer can sign
  without UI; with `upkeep.autoRepair: "whenSignerReady"` a repair runs by itself only while it
  is `silent`. Operations that may sign (`setCategories`, `setDm`, `refresh`, `repair`,
  `withClient`) first wait for `presence.whenReady()` (at most 10 s; an account change
  meanwhile refuses them with `accountMismatch`, a disable of the account meanwhile, also when
  another tab turned it on again, with `cancelled`; nothing sent). `setGateway` waits too; with
  `verifyAccount` it checks the account active after the wait. `enable` does not wait (its
  prompt must follow the tap) and answers `needsUserGesture` with detail `signerNotReady`
  until it resolved.
- **Categories**: `PUBLIC_CATEGORIES` lists every category `setCategories` and `enable`
  accept (all but `dm`); `isPublicCategory(value)` checks one (for example when importing
  stored settings: anything else throws `TypeError` there).
- **DM** is never a category: show `DM_CONSENT_STATEMENTS`, then pass
  `push.createDmConsent()` to `enable({ dm })` or `setDm`. A token from before an account
  switch or a disable is refused (`cancelled`, `staleConsent`). A consent is for the gateway
  it was given for: once another gateway is selected it is dropped and `desired.dm` is `false`.
- **Storage and tabs**: one value in the `RecordStore` shared with the Service Worker
  (default `IndexedDbRecordStore`; a custom store must implement `updateValue`), changes under
  the `nostr-push` Web Lock, other tabs updated through `BroadcastChannel("nostr-push")`. An
  app upgrading from its own L1 code shows `on`: the state is derived from existing routing
  records on first run. DM is never taken over as consented: a record with DM shows
  `desired.dm: false`, `applied.dm: true` and `attention: "pending"`, so ask again
  (`setDm(createDmConsent())` keeps DM; otherwise the next edit or `repair()` turns it off).
- Apps that load the manager lazily set `listen: { serviceWorkerMessages: false }` and forward
  messages that pass `isNostrPushMessage` (from `@nostr-push/sw/messages`) to
  `push.handleMessage(data)`.
- **Signatures** (NIP-98 events of the bound signer, fetched events) are checked with
  `verifier`. `@nostr-push/sdk/manager` uses the built-in one unless you pass yours;
  `@nostr-push/sdk/manager/core` is the same API with `verifier` required and no curve code in
  its bundle:

  ```ts
  // Built-in verifier:
  import { createNostrPush } from "@nostr-push/sdk/manager";
  const push = createNostrPush({ gateway });
  ```

  ```ts
  // Your library's verifier:
  import { createNostrPush } from "@nostr-push/sdk/manager/core";
  import { verifyEvent } from "nostr-tools/pure";
  const push = createNostrPush({ gateway, verifier: verifyEvent });
  ```

### Notification taps

```ts
push.onNotificationClick((click) => {
  if (click.verified && click.forActiveAccount) router.go(`/e/${click.target?.id ?? click.verified.event.id}`);
  else router.go("/notifications"); // generic: never trust click.category alone
});
```

- **Cold** (the app was opened by the click, `#nostr-push-tap=<id>`): `start()` removes the
  fragment first (`clearTapFragment`, default `history.replaceState`), then takes the stored
  tap. With a router that must be ready first, set `listen: { coldTap: false }` and call
  `push.handleColdTap()` after `start()`. **Warm** (an open window): the Service Worker's click
  message (forwarded with `handleMessage` also after `start()`). Before `start()` (or
  `setGateway`) no gateway is loaded, so the default relay sources have no lookup relays and an
  event click ends as `noRelays`.
- Clicks wait for the first handler (at most 32) and are delivered once, to the handlers
  registered at that time; `forActiveAccount` is computed at delivery. After `dispose()`
  nothing is fetched or delivered, and a cold tap not yet taken is left in place. The SDK never
  navigates.
- Only an `event` click of a public category is fetched; test, wake, activation, DM and other
  clicks are delivered as they are. It waits for its account (`tapTimeouts.account`, default
  10 s; else `failure: "otherAccount"`; while another known account is active, it ends after a
  1 s grace instead, unless the account changes meanwhile), then fetches by id from the **approved relays** only:
  `relays` when the app gives it (an array or `(account, { signal }) => relays`, where `signal`
  aborts once `tapTimeouts.relays` passed or on `dispose()`; authoritative, also when
  `[]`: then no attached relay is checked over NIP-11 and `gateway.attachedRelays` stays
  `[]`), otherwise the account's NIP-65 read relays, its `extra` relays at the gateway and,
  when its `attached` source is on, the gateway's attached relays whose NIP-11 document names
  this gateway as `push_gateway` (served at the relay's own URL: a redirect, or a body over
  64 KiB, is not a confirmation). The NIP-65 list is the newest verified `kind:10002` found on
  the confirmed attached relays and the gateway's `fallback_relays` within
  `tapTimeouts.relays`; it is cached for 24 h, and the cached list (even an expired one) is
  used when a lookup finds nothing newer. Never the payload's relay hint; fallback relays are
  never approved.
- Each click is logged through `log` as one line, `tap <source> <type> <failure | target |
  none>` (for example `tap warm event notFound`): no ids, accounts, relays or content.
- `click.verified` (`{ event, relay }`) and `click.target` are set only after every check and
  `checkTappedEvent`. On `noRelays`, `notFound` or `invalid` the manager also emits `sync`
  for the account (refresh its notifications). `fetcher` replaces the built-in WebSocket
  fetcher (`ndkFetcher`, `nostrToolsFetcher`, `rxNostrFetcher`; see "Relay URL forms"
  above); `tapTimeouts.relays` and `.fetch` (default 8 s each) bound the rest, and the
  built-in fetcher gives each relay at most half of `.fetch`, so silent relays cannot hold
  back the others.
- `withClient`'s `commit({ applied })`: to keep the relay sources current, add the `relays`
  of the gateway's `Settings` to `applied` (the `PushSettings` to store), e.g.
  `commit({ applied: { ...applied, relays: settings.relays } })`; without `relays` the stored
  ones are kept for the same subscription.

Upgrading from 0.1.0: see [MIGRATION.md](MIGRATION.md).

Not yet: NIP-9A `kind:30390` publishing, private mutes UI, Web Component / drop-in script,
NIP-42 AUTH for fetching.

## Testing (`@nostr-push/sdk/testing`)

Test doubles and contract suites for apps. Nothing in it imports a test runner, and no other
entry point includes it.

`createTestPush()` is the managed API wired to fakes: a gateway that verifies NIP-98, a signer,
push manager, notification permission, Service Worker, locks, `BroadcastChannel`, clock and
relays. No request or socket leaves the process.

```ts
import { createTestPush, fakeSigner, recordStoreContract } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";

it("asks to retry when the gateway cannot be reached", async () => {
  const t = createTestPush(); // or { signer: fakeSigner({ reject: true }), ... }
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  t.gateway.failNext("network", { method: "POST" });
  expect(await t.push.enable({ categories: ["reply"] })).toMatchObject({ action: "retry" });
  expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
  expect(t.gateway.subs.size).toBe(1);
});

// Your own RecordStore (each call makes a new, empty one):
describe("MyStore", () => {
  for (const c of recordStoreContract(() => new MyStore())) it(c.name, c.run);
});
```

The contract suites return `{ name, run }` cases, so any runner works. With `node:test`:

```ts
import { eventFetcherContract } from "@nostr-push/sdk/testing";
import { test } from "node:test";

// Your own EventFetcher, on the fake relays only (`relays.WebSocket` or `relays.open`):
for (const c of eventFetcherContract((relays) => myFetcher(relays.WebSocket))) test(c.name, c.run);
```

- **Fakes**: `createFakeGateway({ metadata, maxSubscriptions })` (`failNext`, `hold`, `setGone`,
  `expire`, the `seen` log), `fakeSigner({ secretKey, reject, hang, switchTo })` (`prompts`),
  `fakeRelays({ url: events })` (`.fetcher`; `tamperedEvent()`; `nip11` documents),
  `fakePushManager()`, `fakeNotification(permission)`, `fakeServiceWorker()` (`postClick`,
  `postEndpointChanged`, `postSync`), `fakeLocks()`, `fakeBroadcastChannel()`, `FakeClock`.
- **`recordStoreContract(makeStore, { otherConnection })`**: records and values, atomic
  `updateRecord` / `updateValue`, one winner among concurrent `takeNotificationTap` calls.
  `otherConnection(store)` returns a second handle on the same data.
- **`eventFetcherContract(makeFetcher, { timeoutMs, throwingSocket })`**: asks only the given
  relays, reports for each event the endpoint it came from (also across queries, so not from a
  cache), passes on every copy, ends on all-EOSE and on abort, and a failing relay does not stop
  the others. It sees only the sockets made through the fake relays or `globalThis.WebSocket`
  (replaced while a case runs): one opened another way is not seen and may reach the network.
  `makeFetcher` may return `{ fetcher, dispose }`.
  Dispose what keeps reconnecting (NDK: `ndk.pool.removeRelay(url)` for each pool relay).
  `throwingSocket: false` leaves out the case a library cannot pass because it raises an error
  of its own there (rx-nostr 3).
