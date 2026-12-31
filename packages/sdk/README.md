# @nostr-push/sdk

Client SDK for [NIP-WP](../../spec/NIP-WP.md) push gateways, for web apps. Most apps need only
the **managed API** (`@nostr-push/sdk/manager`): one object per page that keeps the device's
registration in step with the user's choice across tabs and accounts, checks tapped events and
reports typed outcomes instead of throwing. The **low-level API** (`@nostr-push/sdk`, see
[Low-level API](#low-level-api-nostrpushclient)) is the protocol toolkit it is built on. No
Nostr library dependency and no framework code: the signer is NIP-07-shaped (`getPublicKey`,
`signEvent`, optional `nip44.encrypt`), by default `window.nostr`.

Contents: [Managed API](#managed-api-nostr-pushsdkmanager) ·
[Recipes](#recipes) (Svelte, React, Vue, DM consent, lazy loading, iOS) ·
[Testing](#testing-nostr-pushsdktesting) · [Low-level API](#low-level-api-nostrpushclient) ·
[MIGRATION.md](MIGRATION.md)

## Managed API (`@nostr-push/sdk/manager`)

```ts
import { createNostrPush } from "@nostr-push/sdk/manager";

const push = createNostrPush({ gateway: "https://push.example.com" });
push.subscribe((state) => render(state)); // Svelte store contract; React: useSyncExternalStore(push.subscribe, push.getSnapshot)
void push.start(); // on app load: prompt-free upkeep, listeners, a cold tap; nothing runs before
await push.setAccount(pubkeyHex); // null when signed out, undefined while not known

// In the click handler (the permission prompt and subscribe must follow the tap):
const result = await push.enable({ categories: ["reply", "mention"] });
if (!result.ok) showError(result.reason, result.action);
```

The page also registers the Service Worker of `@nostr-push/sw` (see its README). Page and
worker share the routing records: ship both packages from the same release.

### Two entries: `/manager` and `/manager/core`

Signatures (NIP-98 events of the bound signer, fetched events) are checked with a `verifier`,
`(event) => boolean | Promise<boolean>`: anything but `true`, a throw or a rejection means
invalid. `@nostr-push/sdk/manager` uses the built-in one (`verifyEvent` from
`@nostr-push/sdk/verify`) unless you pass yours; `@nostr-push/sdk/manager/core` is the same API
with `verifier` required, no curve code in its bundle and two more options
([`relaySources`](#relays-that-do-not-know-the-push-server) and
[`optIn`](#zaps-quotes-and-posts-of-chosen-people)). An app that already ships a verifier
imports `/manager/core` so the built-in one is not bundled twice:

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

The SDK still checks the shape, recomputes the id and checks the relay and the filter itself,
and hands the verifier a **copy** of each event: a verifier that caches its result on the event
object (nostr-tools' `verifyEvent` does) needs no `structuredClone`.

### State

`push.state` (also `getSnapshot()`) is immutable and a new object only when something changed:

- `status`: `loading` (account not known yet) / `noAccount` / `off` / `on` (for the active
  account on this device).
- `desired` (the user's choice) and `applied` (last known at the gateway, with the
  subscription's `status`): categories, `dm` and the sender filter `from`. `desired: null` with `status: "on"` means not
  known yet: a registration taken over from earlier code without stored preferences shows this
  until `refresh()` read it (a "Load settings" button; see the recipes).
- `attention`: `repair` (call `repair()` from the UI), `pending` (a change the gateway has not
  accepted yet; the next edit or `repair()` applies it), `permission` (notifications blocked).
- `busy`: what runs in this tab (`enable`, `disable`, `update`, `repair`, `upkeep`, `refresh`;
  `loadGateway` while `start()` fetches the gateway's metadata; a failure is then in
  `lastOutcome`, and `setGateway(state.deviceGateway)` retries).
- `lastOutcome`: the last failed operation of this tab (cleared by the next success), the
  outcome the operation returned with its name in `op`, as in the `log` line (`enable`,
  `setCategories`, `setGateway`, …; `loadGateway` for the gateway load of `start()`), so a page
  can tell a failed gateway load from another failure.
- `gateway` (`GatewayInfo`: origin, advertised categories, `dmOffered`, `features`, …): the device's
  gateway once loaded. It is the truth about the gateway: after a failed load that a later
  upkeep or `setGateway(origin)` recovered, `gateway` is set while `lastOutcome` may still hold
  the old failure. Where `gateway.features` has `user_auth`, the server is one person's own and signs in to
  their relays as them, so that messages ring too. Before the user turns push on there, say it: "This
  server signs in to your relays as you."
- `deviceGateway`: the origin of the gateway this device has live registrations at (of any
  account, also while signed out), loaded or not; `null` without registrations. While it is set
  and `gateway` is `null`, the gateway's metadata did not load: offer "Retry" with
  `setGateway(state.deviceGateway)` instead of asking the user for the URL again (`lastOutcome`
  may already be cleared by another operation's success).
- `signer`: `silent` / `interactive` / `none` / `unknown` from `presence`, and `pending` until
  `presence.whenReady()` resolved or 10 s passed. The wait starts only with `start()`,
  `setGateway` or an operation that signs, so call `start()` early (on app load), then disable
  the "Turn on" button while `signer` is `pending`.
- `permission`, `support` (`supported` / `unsupported` / `installRequired`: iOS Safari
  outside a Home Screen app), `account`, `otherAccounts` (accounts with live registrations on
  this device).
- `lists` (while `on`): what the gateway holds of the user's lists per kind (`held`: `kind`,
  `id`, `createdAt`), the kinds the preferences need that it does not hold (`missing`: `3`
  while a category uses `"follows"`, `10000` for public mutes), and the last upload (`last`:
  `at`, `outcome`, `sent`), and `encryptedMutes`: the kept `kind:10000` has private
  (encrypted) entries the push server does not apply; see [Lists](#lists).
- `privateMutes` (while `on`, else `null`): `on` (opted in for the device gateway), `held` (the
  gateway holds a list), `stale` (on, but the gateway lacks the current list: call
  `setPrivateMutes` again, normally on the next `kind:10000` load), `clearing` (turned off,
  but the gateway may still hold the old list until a clear succeeds); see
  [Private mutes](#private-mutes).

`subscribe(listener)` calls the listener at once and on every change and returns the
unsubscribe (the Svelte store contract; React `useSyncExternalStore(push.subscribe,
push.getSnapshot)`; Vue and others wrap it, see the recipes).

### Operations and outcomes

Every operation resolves to an `Outcome`: `{ ok: true, value }` or `{ ok: false, reason,
action, detail?, gateway?, retryAfter? }`. Only programmer errors throw (bad arguments, `"dm"`
in `categories`, a store without `updateValue`, use after `dispose()`). `reason` is a code
(`needsUserGesture`, `permissionDenied`, `signerUnavailable`, `accountMismatch`, `cancelled`,
`retryLater`, `refused`, …) and `action` a UI hint (`retry`, `tap`, `repair`, `login`,
`openSettings`, `deleteStale`, `none`): the app owns the words.

- `enable(input?)` (from a click), `disable()`, `setCategories`, `setFrom`, `setDm`, `refresh`,
  `repair`, `sendTest`, `updateLists`, `setPrivateMutes`.
- `setGateway(url, { verifyAccount })` is the "Load" button: `refused`/`gatewayInUse` while
  another gateway has live registrations (checked again right before it selects); it becomes
  `state.gateway` only when the whole call succeeds; the same origin again reloads its
  metadata, also while registrations exist. An origin that serves no nostr-push metadata (a
  `404`, a web page, JSON without a `version`; a typo or a website) is `refused` with detail
  `notAGateway` (action `none`: check the URL), never `needsRepair`; a network error or a `5xx`
  is `retryLater`. `clearGateway()` forgets a loaded gateway no account uses.
- `withClient(fn)` runs `fn` with the bound `NostrPushClient` under the lock; once the account
  changes, every request of that client is refused, bearer ones included. Do not call another
  manager operation inside it (it waits for the same lock).
- **Turning off** is always `disable()`. Do not delete the current subscription through
  `withClient`: the account stays `on` in the manager's state, so `repair()` (and
  `upkeep.autoRepair`) re-creates it. `disable()` also finishes later if the page closes
  before its cleanup ran (the next `start()` takes the registrations down).
- **Edits** send only what the user changed: `setCategories` and `setDm` PATCH those fields
  and keep the rest as the gateway holds it; `enable()` without input while `on` sends
  nothing. While `off` they are stored locally only (`value: null`) and `enable()` applies
  them. A change the gateway did not accept stays `pending` until the next edit or `repair()`;
  `refresh()` and `autoRepair` never apply it.

### Accounts and the signer

- `setAccount` is the only source of the logged-in account. It takes a lowercase hex pubkey
  (decode `npub` yourself; anything else throws `TypeError`), `null` when signed out
  (registrations are kept; a tap for an account then ends as `otherAccount` once
  `tapTimeouts.account` passed) or `undefined` while the account is not known, for example
  until the app's settings have loaded (`status: "loading"`; taps wait for their account, as
  before the first call). Do not pass `null` for "not loaded yet".
- Every signer call is bound to the operation's account (`accountMismatch`, nothing sent) and
  bounded by `signTimeoutMs` (`signerUnavailable`). The same bound applies to the `verifier`
  checking a signed NIP-98 event: one that does not answer is `signerUnavailable` with detail
  `verifierTimeout` (nothing sent). In an operation that signs (`enable`, `setCategories`, `setFrom`,
  `setDm`, `refresh`, `repair`, `withClient`), every request after an account change is refused
  (`accountMismatch`), bearer ones included (for example the follow-ups of a create, or
  `suppress`, `updateLists` and `test` in `withClient`). `sendTest()` uses only the stored
  token of the account that was active when it started and is not re-checked; `updateLists()`
  uses the stored token of the account that signed the lists (see [Lists](#lists)).
- Background work (`start`, visibility and online triggers, Service Worker messages) never
  calls the signer: a step that needs it sets `attention: "repair"`.
- `presence` (`SignerPresence`) tells whether the signer can sign without UI, without calling
  it; with `upkeep.autoRepair: "whenSignerReady"` a repair runs by itself only while it is
  `silent`. Operations that may sign (`setCategories`, `setFrom`, `setDm`, `refresh`, `repair`,
  `withClient`) first wait for `presence.whenReady()` (at most 10 s). An account change
  meanwhile refuses them with `accountMismatch`; a disable of the account meanwhile (in this
  tab, including a `disable()` called in the same tick, or one this tab saw from another tab,
  also when that tab turned it on again) with `cancelled`; nothing is sent either way. Call
  `start()` first: without it the tab does not see other tabs' changes, and its `repair` and
  `withClient` (before any state was loaded, also `setCategories`, `setDm` and `refresh`) run
  on a registration another tab re-created meanwhile. `setGateway` waits too; with `verifyAccount` it checks the account active after
  the wait. `enable` does not wait (its prompt must follow the tap) and answers
  `needsUserGesture` with detail `signerNotReady` until it resolved.
- **nostr-login**: `presence: trackNostrLogin()` from `@nostr-push/sdk/nostr-login` (imports
  nothing; install it before nostr-login's `init` so no `nlAuth` event is missed). Its
  `whenReady()` resolves at the first `nlAuth`, on `ready()` (call it when `init` finished) or
  after `readyTimeoutMs` (default 3 s; nostr-login sends nothing when nobody is logged in).
  Shorter means a signed-out visitor gets a usable "Turn on" button sooner, but a slow `init`
  may then still be running when `enable` asks for the account (`signerUnavailable`); longer
  keeps `state.signer` `pending` that long. Apps that load nostr-login lazily (dynamic import,
  then `init`) should pass `readyTimeoutMs: 10_000` (the manager's own bound) and call
  `ready()` after `init`.

### Categories and DM

- `PUBLIC_CATEGORIES` lists every category `setCategories` and `enable` accept (all but `dm`);
  `isPublicCategory(value)` checks one (for example when importing stored settings: anything
  else throws `TypeError` there). `state.gateway.categories` is what the gateway offers. `quote` and
  `post`, and `zap` at current gateways, are offered apart from it and need
  [one more option](#zaps-quotes-and-posts-of-chosen-people).
- **DM** is never a category: create a token with `push.createDmConsent()` **when you show**
  `DM_CONSENT_STATEMENTS`, and pass that token to `enable({ dm })` or `setDm` when the user
  agrees. A token is bound to the account, the gateway and the account's state when it was
  made: one from before an account switch or a disable is refused (`cancelled`,
  `staleConsent`), so a dialog left open across a switch cannot turn DM on for the other
  account. A consent is for the gateway it was given for: once another gateway is selected it
  is dropped and `desired.dm` is `false`. `setDm(false)` turns DM off.
- A gateway may not offer DM (`state.gateway.dmOffered` is `false`, for example a reference
  gateway without a read policy): show no DM option there. A consent is then ignored (`enable`
  and `setDm` succeed with `dm: false`) and `dm` is never sent. A `dm` the gateway stored
  before it stopped offering DM shows as `applied.dm: true` but is not delivered (the
  gateway's diagnostics report `readiness.dm: "none"`); the next edit removes it. The recipes
  do not show "still on at the push server" where `dmOffered` is `false`.

### Sender filter

- `setFrom(from)` sets who may notify: `"all"` (anyone not muted) or `"follows"` (only accounts
  in the user's follow list), as one value for every public category or per category
  (`{ reaction: "follows" }`; a category left out uses `"all"`, so each call replaces the whole
  filter). `dm` takes none. Anything else throws `TypeError`, also `"none"`: a category is
  turned off with `setCategories`, never with a sender filter. A value not in
  `state.gateway.fromValues` (`"all"` and `"follows"` where the gateway offers them) is `refused`
  with detail `notOffered` (also `enable({ from })` while already on). On a new create,
  `enable` drops such values instead (that category uses `"all"`). Only categories the gateway
  advertises are sent.
- **In a UI**, show each category once: its checkbox (`setCategories`) and, while it is checked,
  two choices, "Everyone" (`"all"`) and "People I follow" (`"follows"`), offering only those in
  `state.gateway.fromValues`. Never offer a "nobody" choice next to the checkbox: unchecking is
  that. DM has the checkbox only (with its consent).
- It is an edit like `setCategories`: sent with a PATCH that keeps the other preferences,
  `pending` until the gateway accepted it, stored locally while off (`value: null`) and sent by
  `enable`, which also takes `from`. `desired.from` and `applied.from` list the categories with a
  filter other than `"all"` (absent: `"all"` everywhere); a filter set by another client is read
  into that form by `refresh()` (state stored by an SDK before `setFrom` shows no filter until a
  `refresh()` or an edit reads the gateway's settings). A `"none"` an older gateway or an earlier
  SDK holds reads as the category off: it is left out of `categories`, and the next edit
  replaces it (see MIGRATION).
- `"follows"` matches nobody until the gateway holds the user's follow list (`kind:3`):
  pass it to `updateLists` (`state.lists.missing` shows `3` until then).

### Lists

**Private mutes.** By default the gateway applies only the public tags of the user's
`kind:10000` (accounts, and the words, hashtags and conversations its `preferences.mutes`
lists): accounts muted privately (in its encrypted `content`) still trigger
notifications, and `state.lists.encryptedMutes` is `true` then ("Your mute list has private
entries the push server does not apply"). Where the gateway offers it
(`state.gateway.privateMutes`), the user can opt in: see [Private mutes](#private-mutes). The
operator can then read those accounts.

The gateway applies `"follows"` and public mutes from the user's signed lists. A gateway may also
read them itself, on the relays it is attached to; the newest wins, whoever brought it. Do not
count on it: the user may keep the lists elsewhere. The SDK reads no relays for them: the app passes the lists it has (from
its own relay subscription, which also sees changes made in other clients, and from what it
publishes) to `updateLists(events)`, whenever it gets them. How often is the app's choice
(every event its subscription delivers, or a "sync" button).

- **Checks first.** Every event must have the NIP-01 shape, its id and signature (`verifier`)
  must be valid, its kind one of `3`, `10000`, `10002`, `10050`, `0`, and all events of one call
  by one author. Otherwise the call rejects with `TypeError` and nothing is kept or sent.
- **Kept in memory.** The newest event per account and kind is kept for this page (never
  stored), also kinds not needed now: choosing `"follows"` later, turning on, or a re-create
  then sends it without the app passing it again. After a reload, pass the lists again.
- **Only what the gateway uses and lacks** is sent, with bearer `POST /lists` (never the
  signer): `kind:3` only while some category uses `"follows"`, `kind:10000` while public mutes
  apply, `10002` / `10050` / `0` only for relay sources and zaps; and only an event newer than
  what the gateway holds (`state.lists.held`). A registration taken over from earlier code
  needs `kind:10000` (the defaults) until `refresh()` reads its settings. Nothing to send:
  `value: null`. Calls for one
  account run one at a time, so passing every copy a relay pool delivers sends one.
- **When it is sent:** at the call; after `enable`, an edit (`setFrom`, `setCategories`,
  `setDm`), `withClient`, `refresh` or `repair`, also when it fails after a re-create (a new subscription starts with no lists; a `200` re-create
  keeps the old one's); and on upkeep for a list whose upload failed. The operation's own
  outcome never depends on it: a failed upload is only in `state.lists.last`.
- **Too large** (`413`): each list is sent alone; one that is still too large is `partial`
  (`detail: "tooLarge"`) and not sent again in this page.
- **Other accounts.** Lists go to the account that signed them: another account enabled on
  this device gets them with its own stored token; `state.lists` shows the active account. An
  account not enabled here keeps them until it is.
- `updateLists` sets no `busy` flag and no `lastOutcome`, and logs only when it sent or failed.
- Privacy: the gateway operator receives the follow list only while a category uses
  `"follows"`, and private mutes only after the user opted in.

### Private mutes

`setPrivateMutes(tags, ack?)` sends the accounts of the user's private mutes to the gateway,
encrypted (NIP-44) to its `pubkey` with the signer's `nip44.encrypt`, so the gateway can
filter notifications from them. `tags` is the decrypted `content` of the user's `kind:10000`
(the app decrypts it, see [the recipe](#private-mute-list)); the SDK keeps only the `p` tags
with a valid pubkey (no relay hints or petnames; `word`, `e` and `t` stay on the device) and
never stores them: only a salted digest is persisted, the list is kept in memory for this page.

- **Opt-in.** Before the first call, show `PRIVATE_MUTES_STATEMENTS` (in your words; the ids
  are stable), then pass `{ operatorReads: true }` from that action only. It opts the account
  in for the device gateway: later calls (on every `kind:10000` the app loads) need no `ack`.
  Without it, and not opted in, the call is `refused` with detail `notOptedIn` and nothing is
  stored or sent. Opting in is per gateway and ends with `disable()`. A malformed `ack`
  throws.
- **Sends only a change.** A call with the list the gateway already holds for this
  subscription and gateway key sends nothing. Otherwise one encrypt and one NIP-98 sign
  (PATCH). While `off` the list is kept and `enable()` sends it with the create.
- **Off.** `setPrivateMutes(null)` opts out and clears the list at the gateway (no `ack`).
  If that clear fails, `state.privateMutes.clearing` stays `true` and `repair()` or another
  `null` call retries it. An empty list (`[]`) clears at the gateway but stays opted in.
- **Outcomes.** `refused` with `notOffered` (the gateway does not offer them; never for
  `null`), `notOptedIn`, or `tooLarge` (over 65,535 bytes, about 900 accounts);
  `signerUnavailable` with `noNip44` for a signer object without `nip44` (with
  `windowNostrSigner()` an extension without NIP-44 fails at the encrypt instead:
  `signerUnavailable`, as a refused prompt). `value` is the settings
  after a PATCH, `null` when nothing was sent.
- **Kept in step.** `state.privateMutes.stale` is `true` while the gateway lacks the current
  list (after a failed send, a re-create, the gateway turning the feature off and on, or a new
  gateway key): the next call sends it, and `repair()` does too when this page holds the list.
  Upkeep never does (it does not use the signer).


### Relays that do not know the push server

A push server normally reads the relays it is attached to. One with `watches_external` in its metadata
also reads relays that do not know it: those the user reads (their `kind:10002`), public ones its
operator chose, and at some servers those of the user's messages. Nothing of that is on unless your site asks
for it:

```ts
import { createNostrPush } from "@nostr-push/sdk/manager/core";
import { verifyEvent } from "@nostr-push/sdk/verify";

const push = createNostrPush({
  gateway: "https://push.example.com",
  verifier: verifyEvent,
  relaySources: { nip65Read: true, fallback: true },
});
```

- **What is sent.** The next create, or the next change the user makes, carries `relays.nip65_read` and
  `relays.fallback`. The SDK does not ask the signer for that alone, so whoever has push on already gets
  the sources with their next change. A source left out stays as the server holds it; `false`
  turns it off. A server that does not offer a source is not asked for it.
- **The relay list.** Pass the user's `kind:10002` to `updateLists`, as the other lists. It goes along
  after the create, and again when it changed. Until the server has one, `state.lists.missing` holds
  `10002`.
- **Messages** need `dmRelays: true` as well: the relays at which the user gets their messages (their
  `kind:10050`; pass it to `updateLists` too). They are read while the user has messages on (`setDm`). A
  server that does not offer messages is not asked for them. Most relays show a closed message to its receiver
  alone, after a sign-in, so this is for a push server of one's own, with `user_auth` in
  `state.gateway.features`. Say it before the user turns push on there: "This server signs in to your
  relays as you."
- **Say it to the user**: the relays on their lists, and the operator's, then learn that this server
  watches their key. Which relays are read, and what one answers, is in the diagnostics
  (`client.diagnostics(id)` in `withClient`).
- **Clicks.** An event that only a relay of the operator's list has is not found after a click: the SDK
  opens the user's own read relays, not those. If you want them, name them in `relays`.
- It is an option of `/manager/core` and `/nip9a`; `/manager` does not know it.

### Zaps, quotes and posts of chosen people

Some push servers can do more than the categories above, but give it only to a site that asks: `zap`
(somebody paid the user), `quote` (told apart from a mention) and `post` (everything new by people the
user picked, the bell in a profile). A site that does nothing keeps what it has: the SDK neither names
nor shows them. To offer them, keep what the user chose and hand the manager a function that says it:

```ts
// file: push-opt-in.ts
import {
  createNostrPush,
  type OptInChoice,
  optInCategories,
  updateAuthors,
} from "@nostr-push/sdk/manager/core";
import { verifyEvent } from "@nostr-push/sdk/verify";

// What your switches and bells show, kept by your app for each account.
const key = (account: string) => `push-more:${account}`;
export const choiceOf = (account: string): OptInChoice =>
  JSON.parse(localStorage.getItem(key(account)) ?? '{"categories":[]}');
const keep = (account: string, choice: OptInChoice) =>
  localStorage.setItem(key(account), JSON.stringify(choice));

export const push = createNostrPush({
  gateway: "https://push.example.com",
  verifier: verifyEvent,
  optIn: optInCategories(choiceOf),
});

/** A switch was turned. Show one for each of `push.state.gateway?.optIn`, off at first. */
export const changeSwitch = async (account: string, choice: OptInChoice) => {
  keep(account, choice);
  // `null`: not known yet here what is on (see "State").
  const loaded = push.state.desired ? undefined : await push.refresh();
  const { desired } = push.state;
  return desired ? push.setCategories(desired.categories) : loaded;
};

/** A bell in a profile, for a user who has `post` on. Nothing to sign. */
export const ring = (account: string, pubkey: string, on: boolean) => {
  const choice = choiceOf(account);
  const others = (choice.authors?.authors ?? []).filter((a) => a !== pubkey);
  const authors = { ...choice.authors, authors: on ? [...others, pubkey] : others };
  keep(account, { ...choice, authors });
  return push.withClient(async (client) => {
    const id = push.state.applied?.id;
    if (id) await updateAuthors(client, id, authors);
  });
};
```

- **When it is sent.** What the user has on goes along with every create and every change, as far as the
  server offers it. The function may be async. When it throws or returns `undefined` ("I cannot tell
  now"), everything stays as the server holds it. The SDK asks for no signature for this alone.
- **`zap`** needs the user's profile: pass their `kind:0` to `updateLists`, as `state.lists.missing` says
  (`0`). Without a lightning address in it no zap rings, and the server does not say so: look for `lud16`
  before you offer the switch.
  `zapFrom: "follows"` keeps out zaps of people the user does not follow.
- **`quote`** has the sender filter of `mention`. Whoever has it off gets quotes as mentions, as before.
- **`post`: say first what it tells.** Before the user turns it on: "This server can see whom you want to
  hear of. Relays can see that somebody at this server does." At a server of the user's own (`user_auth`
  in `state.gateway.features`) that somebody is the user, so say "that you do". A follow list is public, this
  one is not: never fill it with the people they follow. `authors.replies` and `authors.reposts` add
  the people's answers and reposts.
- **How many people**: `limits.max_authors` of the server's metadata (50 at the reference gateway). One
  more is `refused` with `gateway.code` `too_many`, and the list stays as it was; take the name back in
  what you keep.
- **The list is sent again** after every create, and when the server holds another number of people. When it
  did not arrive with a create or a change, that counts all the same (`ok`), and `state.attention` is
  `pending`; `repair()` or the next change brings the list, and `repair()` says why if the server refuses it.
- **Titles.** The Service Worker has no text of its own for `quote` and `post`: without yours it says "New
  notification". `texts.categoryTitles` replaces all of them, so name the others too:
  `{ dm: "…", reply: "…", mention: "…", repost: "…", reaction: "…", zap: "…", quote: "New quote", post: "New post" }`.
- **Clicks.** `click.target` is the quote or the post itself, and for a repost the note it brings. A post of
  somebody who is not on the list opens the generic page.
- **Relays that call the push server** (below) never bring a `post`. For `zap` and `quote` they need a new
  registration like for any other category that is turned on: `confirmSignatures` is asked, and until a relay
  has it, `state.nip9a` shows the group as `pending` there. For `quote` nothing is asked while mentions are on.
- After `switchGateway` (low-level) call `updateAuthors` for each account: the list does not move by itself.
- It is an option of `/manager/core` and `/nip9a`, about 1.5 KB for a site that uses it; `/manager` does not
  know it.

### Relays that call the push server (`@nostr-push/sdk/nip9a`)

A relay with NIP-9A calls the push server itself when an event for the user arrives, so
notifications also come from relays the push server does not read. The user signs one
registration (`kind:30390`) for each such relay. NIP-9A is a draft (read at `8034a82`) and few
relays have it: **0 relays is the normal answer today**.

It is an entry of its own, `/manager/core` with one more option. The other entries know nothing
of it, and without `nip9a: true` this one sends the same requests as they do:

```ts
// file: push-nip9a.ts
import { createNostrPush, type Nip9aHooks } from "@nostr-push/sdk/nip9a";
import { verifyEvent } from "nostr-tools/pure";

/** Sends the event to this one relay and waits for its OK. */
const publish: Nip9aHooks["publish"] = (relay, event, { signal }) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(relay);
    signal.addEventListener("abort", () => ws.close());
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", event]));
    ws.onerror = () => reject(new Error("no connection"));
    ws.onmessage = ({ data }) => {
      const [type, id, ok, message] = JSON.parse(String(data));
      if (type === "OK" && id === event.id) {
        resolve({ ok, message });
        ws.close();
      }
    };
  });

export const push = createNostrPush({
  gateway: "https://push.example.com",
  verifier: verifyEvent,
  nip9a: true,
  publish,
  // Your own dialog; only `true` goes on.
  confirmSignatures: ({ signatures, relays }) =>
    confirm(`Your signer will ask ${signatures} times, for: ${relays.join(", ")}`),
});

/** The button; shown for `off` and `incomplete`, or whenever `signatures` is not 0. */
export const connect = () => push.connectRelays();

push.subscribe(({ nip9a }) => {
  if (nip9a) {
    console.log(nip9a.statement.en, nip9a.relays);
  }
});
```

- **Which relays.** The relays taps are fetched from (`relays`, or the account's NIP-65 read
  relays) whose NIP-11 document says `"9a"`, without those the push server reads itself, up to its
  limit. They are asked once a day after `start()`, and only while push is on and the push server
  takes calls. Nothing is guessed: no `"9a"`, no registration.
- **`state.nip9a`** (`null` while push is off): `status` with a ready `statement`
  (`{ id, en }`; use your own words by `id`), `signatures` (what `connectRelays()` would ask for
  now), `busy`, and for each relay what it `covers` (`public`, `dm`), what is `pending`, and a
  `problem` with the relay's own `message` (render it as text).

  | `status` | Meaning |
  | --- | --- |
  | `unknown` | not looked yet; after an upgrade from the low-level API until `refresh()` or an edit has read the settings |
  | `notOffered` | this push server takes no calls |
  | `noRelays` | none of the user's relays can call: no error, notifications arrive as before |
  | `off` | some can; offer the button |
  | `incomplete` | connected, but a relay is missing or does not cover something enabled |
  | `on` | every relay covers everything enabled |

- **`connectRelays()`**, from a tap, after the app showed `NIP9A_STATEMENTS`. One signature for each
  relay and two for the push server, never more than `confirmSignatures` was told. A signer that
  refuses or does not answer ends the asking: what was done stays, the rest is `missing`, and the
  next `connectRelays()` signs only that. An event a relay did not take goes out again without a
  new signature. `cancelled`: the user did not agree, nothing was sent.
- **Changed categories.** After `setCategories`, `setDm`, `enable` or `repair` changed what is
  enabled, `confirmSignatures` is asked again (`reason: "categories"`), once for each relay; the
  edit itself does not wait. Until the relay took the new registration, or if the user says no, a
  new group is `pending` there.
- **In the background** nothing is signed: about once a week the same event goes out again
  (`publish` with `interactive: false`), and the push server is asked whether the relays' addresses
  hold. A relay whose address is gone (`problem: "address"`) needs a tap.
- **The end.** `disable()` or `disconnectRelays()` publishes nothing. The push server answers the
  relay's next call with `404` and the relay forgets the registration.
- **The event is a secret.** Whoever knows the address in it can call in the relay's name. Send it to
  that relay alone, and keep it out of logs and shared event caches. The SDK keeps the address out
  of its state, outcomes, `log` lines and messages between tabs; a relay's message that quotes it
  becomes `null`, and what `publish` throws is dropped.
- **`readBack(relay, filter)`** is optional. A relay with NIP-9A shows the event to its author only.
  An app that signs in at relays (NIP-42) can read it for the SDK, `null` meaning that it is not
  there; without the hook the relay's `OK` counts.

### Storage, tabs and the Service Worker

- One value in the `RecordStore` shared with the Service Worker (default
  `IndexedDbRecordStore`; a custom store must implement `updateValue`), changes under the
  `nostr-push` Web Lock, other tabs updated through `BroadcastChannel("nostr-push")`. Two tabs
  turning on at once make one registration.
- An app upgrading from its own low-level code shows `on`: on first run the state is derived
  from the existing routing records (see [MIGRATION.md](MIGRATION.md)). DM is never taken
  over as consented: a record with DM shows `desired.dm: false`, `applied.dm: true` and
  `attention: "pending"`, so ask again: show the statements (the token is made then) and pass
  that token to `setDm` when the user agrees to keep DM; otherwise the next edit or `repair()`
  turns it off. The recipes show this as "Direct message notifications are still on at the
  push server" (a turn-off of DM that has not finished, or failed, shows the same state).
- By default the manager listens to the Service Worker's messages (and calls
  `navigator.serviceWorker.startMessages()`). Apps that load the manager lazily set
  `listen: { serviceWorkerMessages: false }` and forward messages that pass
  `isNostrPushMessage` (from `@nostr-push/sw/messages`) to `push.handleMessage(data)`; see
  [Lazy loading](#lazy-loading).

### Notification taps

```ts
push.onNotificationClick((click) => {
  if (click.target && click.forActiveAccount) router.go(`/e/${click.target.id}`);
  else router.go("/notifications"); // generic: never trust click.category alone
});
```

- **Cold** (the app was opened by the click, `#nostr-push-tap=<id>`): `start()` removes the
  fragment first (`clearTapFragment`, default `history.replaceState`), then takes the stored
  tap. With a router that must be ready first, set `listen: { coldTap: false }` and call
  `push.handleColdTap()` after `start()`. A tap opened in two tabs is delivered to one; the
  other gets a generic click with `failure: "noRecord"`. **Warm** (an open window): the
  Service Worker's click message (forwarded with `handleMessage` also after `start()`). Before
  `start()` (or `setGateway`) no gateway is loaded, so the default relay sources have no lookup
  relays and an event click ends as `noRelays`.
- Clicks wait for the first handler (at most 32) and are delivered once, to the handlers
  registered at that time; `forActiveAccount` is computed at delivery. After `dispose()`
  nothing is fetched or delivered, and a cold tap not yet taken is left in place. The SDK never
  navigates.
- `click.target` is the event to open (`relation: "self"` for a reply or mention,
  `"referenced"` for a reaction, repost or zap: the note it refers to); a verified event
  without one (a zap without a note) belongs on the generic page, like an unverified click.
- Only an `event` click of a public category is fetched; test, wake, activation, DM and other
  clicks are delivered as they are. It waits for its account (`tapTimeouts.account`, default
  10 s; else `failure: "otherAccount"`; while another known account is active, it ends after a
  1 s grace instead, unless the account changes meanwhile; while signed out, `null`, it waits
  the whole time, since the app may still be restoring a session: an app whose `null` is final,
  set only once its login state is known, passes a shorter `tapTimeouts.account`, such as
  `3_000`; it is one bound from the click on, so it also limits how long the account may still
  be unknown, `undefined`, while the login is restored: keep it longer than that takes, or a slow
  cold start ends as `otherAccount`), then fetches by id from the
  **approved relays** only: `relays` when the app gives it (an array or
  `(account, { signal }) => relays`, where `signal` aborts once `tapTimeouts.relays` passed or
  on `dispose()`; authoritative, also when `[]`: then no attached relay is checked over NIP-11
  and `gateway.attachedRelays` stays `[]`), otherwise the account's NIP-65 read relays, its
  `extra` relays at the gateway and, when its `attached` source is on, the gateway's attached
  relays whose NIP-11 document names this gateway as `push_gateway` (served at the relay's own
  URL: a redirect, or a body over 64 KiB, is not a confirmation). The NIP-65 list is the newest
  verified `kind:10002` found on the confirmed attached relays and the gateway's
  `fallback_relays` within `tapTimeouts.relays`; it is cached for 24 h, and the cached list
  (even an expired one) is used when a lookup finds nothing newer. Never the payload's relay
  hint; fallback relays are never approved.
- `click.verified` (`{ event, relay }`) and `click.target` are set only after every check and
  `checkTappedEvent`. On `noRelays`, `notFound` or `invalid` the manager also emits `sync`
  for the account (`push.on("sync", …)`: refresh its notifications). `fetcher` replaces the
  built-in WebSocket fetcher (`ndkFetcher`, `nostrToolsFetcher`, `rxNostrFetcher`; see
  [Adapters](#adapters)); `tapTimeouts.relays` and `.fetch` (default 8 s each) bound the
  rest, and the built-in fetcher gives each relay at most half of `.fetch`, so silent relays
  cannot hold back the others.
- `withClient`'s `commit({ applied })`: to keep the relay sources current, add the `relays`
  of the gateway's `Settings` to `applied` (the `PushSettings` to store), e.g.
  `commit({ applied: { ...applied, relays: settings.relays } })`; without `relays` the stored
  ones are kept for the same subscription.

### Log

`log(op, summary)` gets one line per operation (`setCategories ok`,
`enable refused gateway 429 limit`; `safeSummary` of the outcome), per gateway load at start
(`loadGateway ok` or its failure) and per click (`tap <source> <type> <failure | target |
none>`, e.g. `tap warm event notFound`). Lines carry codes only: no ids, accounts, relays,
tokens, endpoints or content.

Not yet: private word and thread mutes, Web Component / drop-in script, NIP-42 AUTH for fetching,
switching the gateway while registrations exist (disable first).

## Recipes

Framework bindings are a few lines on top of `subscribe` / `getSnapshot`; the SDK ships none.
The code blocks below are type-checked by the SDK's tests (the templates are not).

### App wiring

One module creates the manager, starts it on app load and maps taps to the app's routes. This
one is for an app that logs in with nostr-login, which it loads lazily; an app without
nostr-login leaves `presence` out (the manager then does not wait for a signer to settle):

```ts
// file: push.ts
import { createNostrPush, type NotificationClick } from "@nostr-push/sdk/manager";
import { trackNostrLogin } from "@nostr-push/sdk/nostr-login";

// Only with nostr-login. Installed before its init, so no nlAuth event is missed.
const presence = trackNostrLogin({ readyTimeoutMs: 10_000 });

export const push = createNostrPush({ gateway: "https://push.example.com", presence });

/** nostr-login loaded lazily: once its init finished, nobody logged in need not wait 10 s. */
export const loadLogin = async (): Promise<void> => {
  const { init } = await import("nostr-login");
  await init({});
  presence.ready();
};

/** The route for a tap: the verified event of the active account, else the generic page. */
export const routeOf = (click: NotificationClick): string =>
  click.target && click.forActiveAccount ? `/e/${click.target.id}` : "/notifications";

/**
 * On app load: taps go to the app's router; start() also settles `state.signer`. Returns the
 * unsubscribe of the tap handler (an effect's cleanup, so React StrictMode keeps one handler).
 */
export const startPush = (navigate: (path: string) => void): (() => void) => {
  const off = push.onNotificationClick((click) => navigate(routeOf(click)));
  void push.start();
  return off;
};

/** From the app's login state: hex pubkey, `null` when signed out, `undefined` while loading. */
export const followAccount = (pubkey: string | null | undefined): Promise<void> =>
  push.setAccount(pubkey);
```

The settings pages below show the state, call `enable()` directly in the click handler (nothing
awaited before it: on iOS the permission prompt and subscribe must follow the tap), let the
user pick categories, ask for DM consent and offer "Load settings" and "Repair" when needed.
A checkbox shows the state, not the click: the handler puts the box back to the state, and the
state ticks it once the change is made (so Cancel or a failed change leaves it as it was).
While `on` with unknown settings (`desired: null`) the boxes are disabled until "Load
settings": one tick would otherwise replace categories nobody has seen. When the push server
still sends DM but the choice is off (`applied.dm` but not `desired.dm`: a DM registration
taken over from earlier code, or a turn-off of DM that failed), the page says so and offers to
keep DM (through the statements) or turn it off, instead of a silent "Repair" that would turn
DM off; it is hidden while an operation runs, since every turn-off of DM passes through this
state. They share a tiny helper that turns outcomes into text (put your i18n here):

```ts
// file: outcome.ts
import type { Outcome } from "@nostr-push/sdk/manager";

/** `null` when it went well; otherwise a message for the user. */
export const problem = (o: Outcome<unknown>): string | null => {
  if (o.ok) {
    return null;
  }
  switch (o.reason) {
    case "needsUserGesture":
      return "Please press the button again.";
    case "permissionDenied":
      return "Notifications are blocked in the browser settings.";
    case "noAccount":
    case "signerUnavailable":
      return "Log in with a signing method first.";
    case "accountMismatch":
    case "cancelled":
      return "The account or the settings changed meanwhile. Check them and try again.";
    case "needsRepair":
      return "Notifications need a repair.";
    case "retryLater":
    case "failed":
      return "The push server cannot be reached. Try again later.";
    default:
      return `Could not change notifications (${o.reason}${o.detail ? `, ${o.detail}` : ""}).`;
  }
};
```

### Svelte

The manager is a Svelte store: `$push` is the current state.

```svelte
<!-- file: PushSettings.svelte -->
<script lang="ts">
  import {
    DM_CONSENT_STATEMENTS,
    type DmConsent,
    type Outcome,
    type PublicCategory,
  } from "@nostr-push/sdk/manager";
  import { problem } from "./outcome";
  import { push } from "./push";

  let message: string | null = $state(null);
  // Made when the DM statements are shown, used when the user agrees.
  let consent: DmConsent | null = $state(null);
  // A token is for one account and gateway: close the statements when either changes.
  const scope = $derived(`${$push.account} ${$push.gateway?.origin}`);
  $effect(() => {
    void scope;
    consent = null;
  });
  // On, but the settings are not known yet: "Load settings" first.
  const notLoaded = $derived($push.status === "on" && $push.desired === null);
  // The push server still sends DM, the choice is off: taken over from earlier code, or a
  // turn-off of DM that failed (every turn-off passes through this, so not while busy). Only
  // where the gateway may offer DM: elsewhere it delivers none, and Repair removes it.
  const dmStillOn = $derived(
    $push.gateway?.dmOffered !== false &&
      $push.applied?.dm === true &&
      $push.desired?.dm === false &&
      $push.busy === null,
  );

  const run = async (op: Promise<Outcome<unknown>>) => {
    message = problem(await op);
  };
  const toggle = (box: HTMLInputElement, c: PublicCategory) => {
    const chosen = $push.desired?.categories ?? [];
    box.checked = chosen.includes(c); // the state ticks it once the change is made
    void run(push.setCategories(chosen.includes(c) ? chosen.filter((x) => x !== c) : [...chosen, c]));
  };
  const dmChanged = (box: HTMLInputElement) => {
    box.checked = $push.desired?.dm ?? false; // also after Cancel or a failed setDm
    if ($push.desired?.dm) {
      void run(push.setDm(false));
    } else {
      consent = push.createDmConsent();
    }
  };
  const agree = () => {
    if (consent) {
      void run(push.setDm(consent));
      consent = null;
    }
  };
</script>

{#if $push.support === "installRequired"}
  <p>Add this app to your Home Screen to get notifications.</p>
{:else if $push.support === "supported"}
  {#if $push.status === "on"}
    <button disabled={$push.busy !== null} onclick={() => run(push.disable())}>Turn off</button>
  {:else}
    <button
      disabled={$push.status !== "off" || $push.busy !== null || $push.signer === "pending"}
      onclick={() => run(push.enable())}>Turn on</button>
  {/if}
  {#if notLoaded}
    <button onclick={() => run(push.refresh())}>Load settings</button>
  {/if}
  {#each $push.gateway?.categories ?? [] as c}
    <label>
      <input
        type="checkbox"
        disabled={notLoaded}
        checked={$push.desired?.categories.includes(c) ?? false}
        onchange={(e) => toggle(e.currentTarget, c)} />
      {c}
    </label>
  {/each}
  {#if $push.gateway?.dmOffered}
    <label>
      <input
        type="checkbox"
        disabled={notLoaded}
        checked={$push.desired?.dm ?? false}
        onchange={(e) => dmChanged(e.currentTarget)} />
      Direct messages
    </label>
  {/if}
  {#if dmStillOn}
    <p>
      Direct message notifications are still on at the push server.
      <button onclick={() => (consent = push.createDmConsent())}>Keep them</button>
      <button onclick={() => run(push.repair())}>Turn them off</button>
    </p>
  {:else if $push.attention === "repair" || $push.attention === "pending"}
    <button onclick={() => run(push.repair())}>Repair</button>
  {/if}
  {#if consent}
    <dialog open>
      {#each DM_CONSENT_STATEMENTS as s}<p>{s.en}</p>{/each}
      <button onclick={agree}>Agree</button>
      <button onclick={() => (consent = null)}>Cancel</button>
    </dialog>
  {/if}
  {#if message}<p role="alert">{message}</p>{/if}
{/if}
```

Wire it in the root layout: `onMount(() => startPush(goto))` (SvelteKit: also
`clearTapFragment: (url) => goto(url, { replaceState: true })` in `createNostrPush`), and
`$effect(() => void followAccount(session.pubkey))` from the app's login state.

### React

```tsx
// file: PushSettings.tsx
import {
  DM_CONSENT_STATEMENTS,
  type DmConsent,
  type Outcome,
  type PublicCategory,
} from "@nostr-push/sdk/manager";
import { useEffect, useState, useSyncExternalStore } from "react";
import { problem } from "./outcome";
import { push } from "./push";

export function PushSettings() {
  const state = useSyncExternalStore(push.subscribe, push.getSnapshot);
  const [message, setMessage] = useState<string | null>(null);
  // Made when the DM statements are shown, used when the user agrees.
  const [consent, setConsent] = useState<DmConsent | null>(null);
  // A token is for one account and gateway: close the statements when either changes.
  useEffect(() => setConsent(null), [state.account, state.gateway?.origin]);

  const run = async (op: Promise<Outcome<unknown>>) => setMessage(problem(await op));
  const chosen = state.desired?.categories ?? [];
  // On, but the settings are not known yet: "Load settings" first.
  const notLoaded = state.status === "on" && state.desired === null;
  // The push server still sends DM, the choice is off: taken over from earlier code, or a
  // turn-off of DM that failed (every turn-off passes through this, so not while busy). Only
  // where the gateway may offer DM: elsewhere it delivers none, and Repair removes it.
  const dmStillOn =
    state.gateway?.dmOffered !== false &&
    state.applied?.dm === true &&
    state.desired?.dm === false &&
    state.busy === null;
  // Controlled boxes: React puts them back to the state after the click.
  const toggle = (c: PublicCategory) =>
    run(push.setCategories(chosen.includes(c) ? chosen.filter((x) => x !== c) : [...chosen, c]));
  const dmChanged = () =>
    state.desired?.dm ? run(push.setDm(false)) : setConsent(push.createDmConsent());
  const agree = () => {
    if (consent) {
      void run(push.setDm(consent));
      setConsent(null);
    }
  };

  if (state.support === "installRequired") {
    return <p>Add this app to your Home Screen to get notifications.</p>;
  }
  if (state.support !== "supported") {
    return null;
  }
  return (
    <section>
      {state.status === "on" ? (
        <button disabled={state.busy !== null} onClick={() => run(push.disable())}>
          Turn off
        </button>
      ) : (
        <button
          disabled={state.status !== "off" || state.busy !== null || state.signer === "pending"}
          onClick={() => run(push.enable())}
        >
          Turn on
        </button>
      )}
      {notLoaded && <button onClick={() => run(push.refresh())}>Load settings</button>}
      {state.gateway?.categories.map((c) => (
        <label key={c}>
          <input
            type="checkbox"
            disabled={notLoaded}
            checked={chosen.includes(c)}
            onChange={() => toggle(c)}
          />{" "}
          {c}
        </label>
      ))}
      {state.gateway?.dmOffered && (
        <label>
          <input
            type="checkbox"
            disabled={notLoaded}
            checked={state.desired?.dm ?? false}
            onChange={dmChanged}
          />{" "}
          Direct messages
        </label>
      )}
      {dmStillOn ? (
        <p>
          Direct message notifications are still on at the push server.{" "}
          <button onClick={() => setConsent(push.createDmConsent())}>Keep them</button>
          <button onClick={() => run(push.repair())}>Turn them off</button>
        </p>
      ) : (
        (state.attention === "repair" || state.attention === "pending") && (
          <button onClick={() => run(push.repair())}>Repair</button>
        )
      )}
      {consent && (
        <dialog open>
          {DM_CONSENT_STATEMENTS.map((s) => (
            <p key={s.id}>{s.en}</p>
          ))}
          <button onClick={agree}>Agree</button>
          <button onClick={() => setConsent(null)}>Cancel</button>
        </dialog>
      )}
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
```

Wire it at the root: `useEffect(() => startPush(navigate), [])` with the router's `navigate`
(the returned unsubscribe is the cleanup, so StrictMode's second run leaves one tap handler;
`start()` is idempotent) and `useEffect(() => void followAccount(pubkey), [pubkey])` from the
login state.

### Vue

```vue
<!-- file: PushSettings.vue -->
<script setup lang="ts">
import {
  DM_CONSENT_STATEMENTS,
  type DmConsent,
  type Outcome,
  type PublicCategory,
} from "@nostr-push/sdk/manager";
import { computed, onUnmounted, shallowRef, watch } from "vue";
import { problem } from "./outcome";
import { push } from "./push";

const state = shallowRef(push.state);
onUnmounted(
  push.subscribe((s) => {
    state.value = s;
  }),
);
const message = shallowRef<string | null>(null);
// Made when the DM statements are shown, used when the user agrees.
const consent = shallowRef<DmConsent | null>(null);
// A token is for one account and gateway: close the statements when either changes.
watch(
  () => `${state.value.account} ${state.value.gateway?.origin}`,
  () => {
    consent.value = null;
  },
);
// On, but the settings are not known yet: "Load settings" first.
const notLoaded = computed(() => state.value.status === "on" && state.value.desired === null);
// The push server still sends DM, the choice is off: taken over from earlier code, or a
// turn-off of DM that failed (every turn-off passes through this, so not while busy). Only
// where the gateway may offer DM: elsewhere it delivers none, and Repair removes it.
const dmStillOn = computed(
  () =>
    state.value.gateway?.dmOffered !== false &&
    state.value.applied?.dm === true &&
    state.value.desired?.dm === false &&
    state.value.busy === null,
);

async function run(op: Promise<Outcome<unknown>>) {
  message.value = problem(await op);
}
function toggle(e: Event, c: PublicCategory) {
  const chosen = state.value.desired?.categories ?? [];
  // The state ticks the box once the change is made.
  (e.target as HTMLInputElement).checked = chosen.includes(c);
  void run(push.setCategories(chosen.includes(c) ? chosen.filter((x) => x !== c) : [...chosen, c]));
}
function dmChanged(e: Event) {
  // Also after Cancel or a failed setDm.
  (e.target as HTMLInputElement).checked = state.value.desired?.dm ?? false;
  if (state.value.desired?.dm) {
    void run(push.setDm(false));
  } else {
    consent.value = push.createDmConsent();
  }
}
function agree() {
  if (consent.value) {
    void run(push.setDm(consent.value));
    consent.value = null;
  }
}
</script>

<template>
  <p v-if="state.support === 'installRequired'">Add this app to your Home Screen to get notifications.</p>
  <section v-else-if="state.support === 'supported'">
    <button v-if="state.status === 'on'" :disabled="state.busy !== null" @click="run(push.disable())">Turn off</button>
    <button
      v-else
      :disabled="state.status !== 'off' || state.busy !== null || state.signer === 'pending'"
      @click="run(push.enable())">Turn on</button>
    <button v-if="notLoaded" @click="run(push.refresh())">Load settings</button>
    <label v-for="c in state.gateway?.categories ?? []" :key="c">
      <input
        type="checkbox"
        :disabled="notLoaded"
        :checked="state.desired?.categories.includes(c) ?? false"
        @change="toggle($event, c)" /> {{ c }}
    </label>
    <label v-if="state.gateway?.dmOffered">
      <input type="checkbox" :disabled="notLoaded" :checked="state.desired?.dm ?? false" @change="dmChanged" />
      Direct messages
    </label>
    <p v-if="dmStillOn">
      Direct message notifications are still on at the push server.
      <button @click="consent = push.createDmConsent()">Keep them</button>
      <button @click="run(push.repair())">Turn them off</button>
    </p>
    <button v-else-if="state.attention === 'repair' || state.attention === 'pending'" @click="run(push.repair())">
      Repair
    </button>
    <dialog v-if="consent" open>
      <p v-for="s in DM_CONSENT_STATEMENTS" :key="s.id">{{ s.en }}</p>
      <button @click="agree">Agree</button>
      <button @click="consent = null">Cancel</button>
    </dialog>
    <p v-if="message" role="alert">{{ message }}</p>
  </section>
</template>
```

Wire it in the root component: `onUnmounted(startPush((path) => router.push(path)))` in
`setup` and `watch(pubkey, (p) => void followAccount(p), { immediate: true })` from the login
state.

### DM consent

The rule behind the dialogs above, for any framework:

1. Show `DM_CONSENT_STATEMENTS` (translate `en` by `id`) and create the token **then**:
   `const token = push.createDmConsent()`.
2. On "Agree", pass that same token: `push.setDm(token)` (or `push.enable({ dm: token })` when
   turning on). Never create the token in the "Agree" handler: it would always be fresh, and
   a switch of account or gateway while the statements were open would go unnoticed.
3. Close the statements (drop the token) when the account or gateway changes. A stale token is
   refused anyway (`cancelled`, detail `staleConsent`), and nothing is sent.

DM is all or none, never a default, and never taken over from stored settings (also not from
an app's own earlier preferences, see MIGRATION).

### Follow and mute lists

Feed the user's lists to the SDK from the app's relay subscription; the SDK keeps the newest
and sends only what the gateway lacks, so passing every event is fine. With NDK:

```ts
// file: lists-ndk.ts
import NDK from "@nostr-dev-kit/ndk";
import { push } from "./push";

/** The user's follow and mute lists as they arrive, also later changes made in other clients. */
export const feedLists = (ndk: NDK, pubkey: string): (() => void) => {
  const sub = ndk.subscribe({ kinds: [3, 10000], authors: [pubkey] }, { closeOnEose: false });
  // A forged relay event rejects (TypeError): ignore it.
  sub.on("event", (e) => push.updateLists([e.rawEvent()]).catch(() => {}));
  return () => sub.stop();
};
```

With rx-nostr:

```ts
// file: lists-rx.ts
import { createRxBackwardReq, type RxNostr } from "rx-nostr";
import { push } from "./push";

/** A one-off read of the user's lists, e.g. on start or from a "Sync" button. */
export const syncLists = (rxNostr: RxNostr, pubkey: string): void => {
  const req = createRxBackwardReq();
  rxNostr.use(req).subscribe(({ event }) => {
    push.updateLists([event]).catch(() => {});
  });
  req.emit({ kinds: [3, 10000], authors: [pubkey] });
  req.over();
};
```

After the app itself publishes a new follow or mute list, pass the signed event too:
`await push.updateLists([signed])`. A "last upload attempt" line shows `state.lists.last?.at`
with its `outcome` and `sent` kinds (a failed attempt moves it too; `state.lists.held` is what
the push server has), and
`state.lists.missing` tells what is not in effect yet ("Follow list not sent yet").

### Private mute list

The app decrypts its own `kind:10000` (it does so anyway to hide muted accounts in its
timeline) and passes the tags; content written with NIP-04 has `?iv=`. When it cannot decrypt
(a refused prompt, a signer without that scheme), it passes nothing: an empty list would clear
the user's private mutes at the gateway. The opt-in comes from a settings toggle that showed
`PRIVATE_MUTES_STATEMENTS`; the list load needs no `ack` after it.

```ts
// file: private-mutes.ts
import type { NostrEvent } from "@nostr-push/protocol";
import { PRIVATE_MUTES_STATEMENTS } from "@nostr-push/sdk/manager";
import { push } from "./push";

/** The decrypt methods of the app's signer (NIP-07 `window.nostr` has this shape). */
interface Decrypter {
  nip44?: { decrypt(pubkey: string, content: string): Promise<string> };
  nip04?: { decrypt(pubkey: string, content: string): Promise<string> };
}

/**
 * The private tags of the user's own `kind:10000`: `[]` when it has none, `undefined` when
 * they cannot be read (then send nothing).
 */
export const privateTags = async (
  signer: Decrypter,
  list: NostrEvent,
): Promise<string[][] | undefined> => {
  if (!list.content) {
    return [];
  }
  try {
    // Called as methods: a class-based signer needs its `this`.
    const text = list.content.includes("?iv=")
      ? await signer.nip04?.decrypt(list.pubkey, list.content)
      : await signer.nip44?.decrypt(list.pubkey, list.content);
    const tags: unknown = text === undefined ? undefined : JSON.parse(text);
    return Array.isArray(tags) ? (tags as string[][]) : undefined;
  } catch {
    return undefined;
  }
};

/** The texts to show next to the toggle. */
export const statements = PRIVATE_MUTES_STATEMENTS.map((s) => s.en);

/** The settings toggle: on (after the statements were shown) or off. */
export const togglePrivateMutes = async (
  on: boolean,
  signer: Decrypter,
  list: NostrEvent,
): Promise<boolean> => {
  if (!on) {
    return (await push.setPrivateMutes(null)).ok;
  }
  const tags = await privateTags(signer, list);
  return tags !== undefined && (await push.setPrivateMutes(tags, { operatorReads: true })).ok;
};

/** Every `kind:10000` the app loads, also from other clients: sent only when it changed. */
export const onMuteList = async (signer: Decrypter, list: NostrEvent): Promise<void> => {
  await push.updateLists([list]).catch(() => {});
  if (push.state.privateMutes?.on) {
    const tags = await privateTags(signer, list);
    if (tags !== undefined) {
      await push.setPrivateMutes(tags);
    }
  }
};
```

### Lazy loading

An app that loads the push code only when needed keeps the Service Worker's messages from page
load on and loads the push code when one arrives or when a tap opened the page. Add the
listener in the first bundle, before `DOMContentLoaded`, and call `startMessages()` only after
it: the browser queues the worker's messages only until `DOMContentLoaded` or
`startMessages()`, so a listener added later loses those that came before.

SvelteKit loads the app's code with a dynamic `import()` from an inline script, so its earliest
app code, `src/hooks.client.ts`, may run after `DOMContentLoaded`: import `lazy.ts` there (not
in a layout, which runs later still). A message the worker posts in the gap before it runs is
lost; to close it, keep messages with an inline listener in `app.html` and, once `lazy.ts`
listens, remove that listener (else a later message arrives twice) and pass what it kept to
`receive` (the two blocks below). A notification tap that opens the page is not such a message:
the fragment (`#nostr-push-tap=…`) is read whenever the code runs. `lazy.ts` touches browser
globals only behind `typeof` checks, so a layout may import it (for `routerReady` and
`followAccount`) also when its module is evaluated on the server.

`start()` is called but not awaited before messages are forwarded: it resolves only after the
upkeep, which takes the `nostr-push` lock (another tab may hold it, for example while a signer
prompt is open) and may wait on the network. A click needs none of that: with the app's
`relays` it needs no gateway at all, and the default relay source waits for the gateway load
`start()` began (for up to half of `tapTimeouts.relays`, 4 s by default). Clicks reach the router only once it can navigate (`routerReady`): the
manager keeps clicks that resolve before any handler exists (at most 32) and delivers them to
the first one, so a test, wake or DM click, which needs no fetch and resolves at once, does not
reach a router that is not ready yet.

```ts
// file: lazy.ts
import type { NostrPush } from "@nostr-push/sdk/manager";
import { isNostrPushMessage } from "@nostr-push/sw/messages";

// The app's login state: hex pubkey, `null` when signed out, `undefined` while loading.
let account: string | null | undefined;
let push: NostrPush | undefined;
let loading: Promise<NostrPush> | undefined;
// The router's navigate, once it can navigate.
let go: ((path: string) => void) | undefined;

// Until the manager runs, messages wait here; the first one loads it.
const early: unknown[] = [];
let forward = (data: unknown): void => {
  early.push(data);
  void loadPush();
};
/** A Service Worker message; also those an inline buffer in the page kept (see SvelteKit above). */
export const receive = (data: unknown): void => {
  if (isNostrPushMessage(data)) {
    forward(data);
  }
};
// Only in a browser with a Service Worker: the module may also be evaluated on the server.
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => receive(e.data));
  navigator.serviceWorker.startMessages();
}

/** Clicks go to the router only once both exist; earlier ones wait in the manager. */
const routeClicks = (): void => {
  const navigate = go;
  if (push && navigate) {
    push.onNotificationClick((click) => {
      navigate(click.target && click.forActiveAccount ? `/e/${click.target.id}` : "/notifications");
    });
  }
};

/** Once, when the router can navigate (SvelteKit: `routerReady(goto)` in the root layout's `onMount`). */
export const routerReady = (navigate: (path: string) => void): void => {
  go = navigate;
  routeClicks();
};

/** One manager per page: every caller gets the same one. */
export const loadPush = (): Promise<NostrPush> => {
  loading ??= (async () => {
    const { createNostrPush } = await import("@nostr-push/sdk/manager");
    const created = createNostrPush({
      gateway: "https://push.example.com",
      listen: { serviceWorkerMessages: false },
    });
    push = created;
    routeClicks();
    void created.setAccount(account); // a tap waits for its account
    // Not awaited (see above); called before handleMessage, so a click waits for its gateway load.
    void created.start();
    forward = (data) => void created.handleMessage(data);
    for (const data of early.splice(0)) {
      forward(data);
    }
    return created;
  })().catch((e: unknown) => {
    // A failed load (for example the chunk could not be fetched): the next call tries again.
    push?.dispose();
    push = undefined;
    loading = undefined;
    throw e;
  });
  return loading;
};

/** From the app's login state, also while the push code is not loaded. */
export const followAccount = (pubkey: string | null | undefined): void => {
  account = pubkey;
  void push?.setAccount(pubkey);
};

// The page was opened by a tap (`#nostr-push-tap=<id>`): load now, start() takes it.
if (
  typeof location !== "undefined" &&
  new URLSearchParams(location.hash.slice(1)).has("nostr-push-tap")
) {
  void loadPush();
}
```

SvelteKit, closing the gap before `hooks.client` runs:

```html
<!-- file: app.html -->
<script>
  // In <head>: keeps the worker's messages until lazy.ts listens.
  window.pushEarly = [];
  window.pushKeep = (e) => window.pushEarly.push(e.data);
  navigator.serviceWorker?.addEventListener("message", window.pushKeep);
</script>
```

```ts
// file: hooks.client.ts
import { receive } from "./lazy";

// lazy.ts listens now (it ran above): stop the inline listener, then pass on what it kept.
const page = window as unknown as {
  pushKeep?: (e: MessageEvent) => void;
  pushEarly?: unknown[];
};
if (page.pushKeep) {
  navigator.serviceWorker?.removeEventListener("message", page.pushKeep);
}
for (const data of page.pushEarly?.splice(0) ?? []) {
  receive(data);
}
```

`@nostr-push/sw/messages` and `@nostr-push/sdk/nostr-login` import nothing else, so both fit in
the app's first bundle. A router that must also handle the cold-tap fragment itself (its own
URL clean-up) sets `listen: { coldTap: false }` too and calls `push.handleColdTap()` once it is
ready, after `start()` was called.

### iOS

- Web Push works only in a web app added to the Home Screen (iOS 16.4 and later).
  `state.support` is `installRequired` in Safari outside it: show how to add the app instead
  of the button.
- Call `enable()` directly in the tap's handler, with nothing awaited before it: the
  permission prompt and `subscribe` must follow the user's tap. Load the gateway before
  (`start()` on app load, or `setGateway` from a "Load" button); `enable()` without a loaded
  gateway loads it and answers `needsUserGesture`: ask for a second tap.
- Every push shows a notification (the worker does that); iOS revokes the subscription of an
  app that does not.
- [docs/ios-checklist.md](docs/ios-checklist.md) is the manual check on a real device.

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

- **Fakes**: `createFakeGateway({ metadata, maxSubscriptions })` (`failNext` for one request,
  `down = true` for an outage: every request fails as a network error until set back, so the
  retry of the upkeep right after a failed load at `start()` fails too; `hold`, `setGone`,
  `expire`, the `seen` log, metadata reads included; it checks preferences against its metadata
  and keeps lists like a gateway: the newest per kind, own and signed only, in `Settings.lists`
  and `lists(subId)`; `privateMutes: { pubkey, decrypt(payload, sender) }` offers private mutes
  with a key of the test, e.g. nostr-tools' `nip44.decrypt` with a key generated in the test,
  and `privateMutes(subId)` returns the pubkeys it holds; with `opt_in_categories` in its metadata it
  takes the list for `post`, and `authors(subId)` returns it), `fakeSigner({ secretKey, reject, hang, switchTo })` (`prompts`),
  `fakeRelays({ url: events })` (`.fetcher`; `tamperedEvent()`; `nip11` documents),
  `createTestNip9aPush()` (`createTestPush` with `nip9a: true`: `asks` holds what the user was asked,
  `agree = false` says no; a relay with `nip11: { supported_nips: ["9a"] }` checks the address
  and takes the registration, `onPublish` answers something else, `relays.call(url, event)` lets it
  call; `gateway.called`, `renewCallbacks()` and `degradeCallback(url)` are the gateway's side),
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

## Low-level API (`NostrPushClient`)

`@nostr-push/sdk` is the protocol toolkit under the managed API: every gateway operation, the
routing records shared with the Service Worker, and the tap helpers. Apps that need full
control use it directly (or through `withClient`); it stays documented and semver-stable.

```ts
import { IndexedDbRecordStore, NostrPushClient, subscribeWithKey } from "@nostr-push/sdk";

const client = new NostrPushClient({ gateway: "https://push.example.com", store: new IndexedDbRecordStore() });
const meta = await client.metadata(true); // re-read on start
const registration = await navigator.serviceWorker.ready;
const { subscription } = await subscribeWithKey(registration.pushManager, meta.vapid_public_key);
const { settings } = await client.create({ subscription, preferences: { categories: ["reply", "mention"] } });
```

### Adapters

Separate entry points, optional peer dependencies (signers for both APIs, fetchers and presence for
the managed one):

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

### What the client implements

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
  `retryRetiredDeletes` on later starts). With `nip9a: nip9aSwitch({ publish, confirmSignatures,
  verifier })` from `@nostr-push/sdk/nip9a` the
  [relays that called](#relays-that-call-the-push-server-nostr-pushsdknip9a) the old gateway go
  along: the signatures are asked for after the losses and before the endpoint is released, each
  relay gets a fresh address after the create, and `result.nip9a` names those that are missing.
- Categories a gateway gives only to a client that names them (`opt_in_categories`):
  `optInOffered(metadata)` says which to show a switch for; name those that are on in
  `preferences.categories`, in every `change` too, since it replaces the whole object.
  `updateAuthors(client, id, { authors, replies, reposts })` says whose posts ring for a subscription
  with `post` on, with the bearer token; send it again after every create. `checkTappedPost` is
  `checkTappedEvent` for such a post: its author has to be on the list you give it.

### Helpers for code built on the client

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
  network failure because `fetch` throws one. An `UnsupportedGatewayError` with a `version` is
  `gatewayUnsupported`; without one (the answer was not gateway metadata) it is `refused`,
  detail `notAGateway`.
- `RecordStore.updateValue?(key, fn)` is an atomic read-modify-write of a stored value, with a
  synchronous `fn` (`undefined` writes nothing). The shipped stores implement it.
