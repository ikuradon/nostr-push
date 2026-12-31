# @nostr-push/gateway

Reference [NIP-WP](../../spec/NIP-WP.md) push gateway. It reads the relays it is **attached** to,
which know it and let it read. Two switches, both off by default, add other sources, or replace that
one: relays that call it (`ACCEPT_NIP9A`, see **NIP-9A callbacks**), and relays that do not know it, for
users who ask for that (`WATCH_EXTERNAL`, see **Outside relays**). `MODE=personal` makes it a gateway for
one person, whose messages it can watch too (see **A gateway for one person**). It implements the operation table of
the NIP and follows [GUIDE §1–2](../../spec/GUIDE.md).

```sh
cp .env.example .env   # fill in keys; never commit them
pnpm --filter @nostr-push/gateway vapid   # prints a VAPID key pair
pnpm --filter @nostr-push/gateway build
node --env-file=.env packages/gateway/dist/main.js
```

## How it works

- **HTTP API** (`src/http`): every route of the NIP's table, CORS preflight on every route,
  NIP-98 (300 s window, `payload`, `d`, full `u` rebuilt from `GATEWAY_ORIGIN`, single-use ids
  persisted for 600 s) and bearer tokens (32 random bytes, stored as SHA-256, compared in
  constant time). Bodies over `max_body_bytes` get `413 too_large`.
- **Storage** (`src/db.ts`): SQLite via `node:sqlite` (no native addon). Subscriptions, token
  hashes, endpoint revisions, lists (newest per kind), checkpoints, seen ids, the push queue,
  storm counters and NIP-98 replay ids. Files from earlier versions are upgraded on open
  (`PRAGMA user_version`; see `#migrate`). Schema 4 rewrites a stored legacy `from: none`
  (category off) as the category left out, as a create or PATCH now stores it (GUIDE §1.3).
  Schema 5 keeps the storm counters by class, schema 6 adds the NIP-9A callbacks, schema 8
  the remote signer and the setup page of a personal gateway, schema 9 the people named for `post`. An older gateway does not work on an upgraded
  file: copy the database before an update (see **Backup**) to be able to go back.
- **Relays** (`src/relay`): per attached relay one **privileged** connection that answers
  NIP-42 `AUTH` as the gateway key (restricted kinds `1059`/`4`, plus `PRIVILEGED_PUBLIC_KINDS`
  for mixed-ACL kinds) and one **anonymous** connection for public kinds. The privileged
  connection is opened only while DM notifications are on or `PRIVILEGED_PUBLIC_KINDS` is set
  (see **DM notifications** below). One logical REQ per
  (subscription, filter group, connection), carried in merged wire REQs (see **REQ batching**
  below). An event is anonymously readable only if it came on
  the anonymous connection or an anonymous read by id on the anonymous socket finds it;
  otherwise previews are omitted. The anonymous connection also reads the registered users' own
  follow and mute lists (`src/relay/lists.ts`, GUIDE §1.2), as far as their settings need them, so
  that a change made on another device counts at once; the newest list wins, whoever brought it. Relays must be `wss:` on public addresses (checked on the
  resolved address, no redirects) unless the operator sets `ALLOW_PRIVATE_RELAYS=1`. Liveness
  probes have a deadline; a missed one reconnects the socket (half-open detection), while a
  `CLOSED` answer counts as alive. Each wire REQ gets a fresh wire id; failed REQs retry
  with backoff (`reqTimeout · 2^n`, at most 10 minutes; reset on reconnect). NIP-42 follows
  rx-nostr: REQs are sent at once, an AUTH challenge is answered whenever it arrives, and the
  privileged REQs are re-sent after its `OK`. A relay that re-challenges and never answers
  stays not caught up until the socket reconnects.
- **Read policy** (`src/read-policy.ts`): `may_read(recipient | anonymous, event)`. Default
  `deny`. `MAY_READ=p-tag` enables the reference hook; `MAY_READ=command:<path>` runs a
  JSON-lines plugin (`{"id","who","event"}` → `{"id","result":"allow"|"deny"}`). Errors and
  timeouts deny without marking the event seen (a later copy is evaluated again).
- **Intake** (`src/intake.ts`): classification (GUIDE §1.3; a quote of a user's post is a `quote` for whoever
  named that category, and the `mention` it always was for the others), preferences, `follows`, mutes
  (people, words, hashtags and conversations, from the registration and the public `kind:10000`:
  `src/mutes.ts`; private mutes, people only, see below), suppress ids, NIP-40 expiration, freshness by gateway clock, the
  receipt of a zap (see **Zaps**), and one
  transaction for seen id + queued push + live checkpoint, checked against the live lease
  (renew, re-create and endpoint changes apply at once). A post can name hundreds of
  registrations: they are judged one after the other, with a turn for sockets, HTTP and the
  sender every 10 ms. Checkpoints are per connection role;
  privileged ones are verified (authenticated), unverified (a relay that never challenged)
  or the first baseline's boundary, and none advances while an AUTH challenge is pending or
  failed (`docs/spec-notes.md` 16). Schema 3 treats every earlier privileged checkpoint as
  unverified. No seen id, gap or checkpoint is written for a deleted subscription. Baseline
  on first REQ, frozen checkpoint during catch-up (a failed commit keeps it frozen),
  liveness probes advance quiet checkpoints, clamped catch-up windows are reported as `gap`.
- **Delivery** (`src/delivery/sender.ts`): RFC 8291 `aes128gcm`, padding to 256-byte steps within
  `max_payload_bytes`, RFC 8292 VAPID, TTL/Urgency per category, deadline-bounded retries,
  `404/410 → gone` only for the current endpoint revision, `413 →` one wake-only retry, `429`
  backoff per push host, never `gone` on `401/403` from a proof-required bridge, storm
  coalescing into one counted wake-only push for each of two classes, what somebody said and
  what they tapped, so that reactions never hold back a reply (GUIDE §1.8; the count is fixed
  in the queue row, so retries and restarts keep it). Up to 32 sends in flight, at most 4 per push host
  and 8 to all hosts together that `PUSH_ORIGINS` does not name; due rows are picked host by host in SQL,
  so a slow host's backlog never hides another host's rows. Looking for them takes at most a tenth
  of the gateway's time, however long the queue is.
- **Leases**: one expiring push 36 h before expiry, deletion at expiry, seen-id pruning.
- **Operations**: `GET /healthz` is `503` unless every attached relay is subscribed, caught
  up and recently probed (stale or refused connections fail it; a privileged connection that
  is not opened is not part of it, and its `privileged` field says which; without an attached relay
  it is `200` as long as the database can be written, and outside relays count for nothing in it);
  `GET /metrics` (Prometheus) reports relay last-event age, subscribed/caught-up, pending
  REQs, open wire REQs, REQs waiting for room, queued anonymous lookups, truncated REQs,
  newer lists read (`nostr_push_lists_read_total`), cursor lag (oldest active checkpoint), probe age, probe timeouts, queue depth, HTTP
  requests by route, method and status, and counters. Rate limits
  (`RATE_LIMIT_PER_MINUTE`, default 600 per client) key IPv6 clients by /64; `TRUST_PROXY=1`
  takes the last `X-Forwarded-For` hop. See **Running a public gateway** below.
- **Logs** carry only whitelisted fields: no event content, previews, payloads, tokens or
  endpoints; pubkeys as salted hashes (`LOG_SALT` is required).
- **Endpoint rules** (`src/net.ts`): `https:` only, no userinfo, DNS-resolved addresses checked
  against private/loopback/link-local/CGNAT/multicast/ULA ranges at connect time, no redirects,
  5 s connect / 15 s total timeouts. Bridge key documents are fetched under the same rules, also those
  of a bridge nobody listed (see **Bridges of phone apps**), and the documents of lightning addresses.

## DM notifications

`DM_NOTIFICATIONS` decides whether the gateway offers the `dm` category. Unset, it follows
`MAY_READ` (embedders that pass `GatewayOptions.policy` set `dm` in the config themselves):
off with `deny` (the default), because a gateway whose read policy denies everything
could never deliver a DM; `0` turns DM off with any policy (for example while the relay's read
grant is not set up yet); `1` needs `MAY_READ=p-tag` or `command:<path>` (an empty command is
a configuration error), or a gateway without attached relays, where the relay that calls has decided
who may read. With DM off:

- the metadata's `preferences.categories` has no `dm`, so a create or PATCH that asks for it
  gets `400 preference` (the NIP's rule for a category that is not advertised), and the default
  categories are all advertised ones;
- no DM REQ (kinds `1059`/`4`) is sent on any connection;
- the privileged connection and its NIP-42 `AUTH` happen **only if `PRIVILEGED_PUBLIC_KINDS`
  is set**, and then carry only those public kinds; `/healthz` then also depends on that
  connection (a failing `AUTH` makes it `503`). Without `PRIVILEGED_PUBLIC_KINDS` no
  privileged connection is opened, no `AUTH` is sent, and `/healthz` depends on the anonymous
  connection only;
- pushes of the `dm` category still queued from before (DM was on before a restart) are
  dropped, not sent, not even as a wake (`nostr_push_pushes_total{result="dm_off"}`). A
  coalesced wake (storm summary) has no category and carries only a count, so it is still
  sent;
- a subscription that stored `dm` before DM was turned off keeps it in its settings (the
  gateway does not rewrite them), but nothing watches it: its diagnostics report
  `readiness.dm: "none"` and the state `not-covered` for each attached relay, with the
  message `dm notifications are not offered by this gateway` unless the relay already reported
  one. A PATCH must drop `dm`; the SDK's
  manager does that on the next edit.

## Categories an app has to ask for

Three categories stand apart from the others in the metadata, in `opt_in_categories`. A user gets one only if
their app knows it and they turned it on there. An app from before sees nothing new, and registrations that
are stored stay as they are.

| Category | Rings when | Offered | What it means for you |
| --- | --- | --- | --- |
| `quote` | somebody quotes a post of the user | always | nothing: it is an event the gateway gets anyway, and a `mention` for whoever has not turned `quote` on |
| `zap` | somebody pays the user | with `ZAPS=1` | requests to the servers of lightning addresses: see **Zaps** |
| `post` | somebody whom the user chose writes something | with `POSTS=1` | you see whom they chose, and your relays are asked about people who are not your users: see **Posts of chosen people** |

With `MODE=personal` all three are offered unless you say `ZAPS=0` or `POSTS=0`, and nothing is asked before you turn
one on in your app.

**Updating a gateway from before them** takes nothing but the update. The first start brings the database to version
9. The metadata then name `quote`; no relay is asked for more than before, and no push looks different. The other
two you switch on when you have read their sections and told your users what you can see.

**Going back** to the version right before them works, against the rule for older versions: it runs on the
upgraded file, and only what they had turned on of these three stays silent for your users. It does not know the
people named for `post` and leaves them in the file, so run `nostr-push-admin clear-authors` first.

## Zaps

`ZAPS=1` offers the category `zap`: a push for each payment somebody makes for a user's post or profile
([NIP-57](https://github.com/nostr-protocol/nips/blob/master/57.md)), with the sum, who paid and what they
wrote. It is off by default, and on with `MODE=personal`.

Anybody can publish a receipt for a payment that never was. So the gateway tells only one that holds (GUIDE §1.3,
`src/zap-receipt.ts`, `src/zap-keys.ts`): the payer's request in it is signed, the invoice was made for
this request, and the receipt is signed by the server of the user's lightning address. That server signs for all
its customers with one key, so a request that names another address there (`lnurl`) does not count; one
that names none does. Whose key it is stands in a document at this server, which the gateway loads:

- **From where**: the host in the user's profile (`kind:0`, `lud16` or `lud06`), which their client sends along
  or a relay brings. So **strangers name a host that the gateway asks**: `https:` at its usual port and public
  addresses only, one `GET` that says nothing of a payment, 64 KiB and ten seconds at most.
- **How often**: once a day for each address, ahead of any payment, twenty a minute at most. Because of receipts
  five more at once for one person, then one a minute, 300 a minute for everybody, and never the same
  address twice in five minutes. The copies are in memory; after a restart they are loaded anew.
- **When the server is away**, yesterday's copy counts until its day is over. Without one a push waits three
  seconds, then the zap is dropped, and it does not come later.

Without a profile in its lists a registration gets no zaps, and its diagnostics have `0` in `missing_lists`. One
whose profile names no lightning address gets none either. `nostr_push_events_evaluated_total` counts what was
not told: `outcome="zap-invalid"` for a receipt that does not hold, `outcome="zap-unchecked"` for one that nobody
could check. `nostr_push_zap_documents_total` counts the documents, `result="read"` or `"failed"`. If all of them
fail, your firewall may keep `https:` in.

**Turned off again**, whoever has `zap` on keeps it in their settings and gets none. No relay is asked for
receipts then, and no server for documents.

## Posts of chosen people

`POSTS=1` offers the category `post`: a push when somebody whom a user chose writes something new (`kind:1` that
answers nobody, and articles), and with it what this person answers and reposts if the user wants that too.
It is off by default, and on with `MODE=personal`. A gateway that reads no relay (only NIP-9A) does not offer it.

**You can then see whom somebody wants to hear of.** A follow list is public, this one is not. It lies in the database
(`authors`) as long as the category is on, and goes with it, from the log beside the database too. It stands
in no log of this program, no metric and no answer: Settings say how many people it has (`author_count`). Backups
of the database have it. Say in your terms that you can see it.

- **Where it is read**: at your relays, and at relays of the users where the gateway is connected anyway. It
  opens none for these posts and never looks where somebody writes, so a post does not ring if its
  author writes to none of them. Nobody signs in for them, so what only members may read does not ring either.
- **What a relay sees**: one question with `authors`, for all registrations together (`src/relay/posts.ts`). Somebody whom a thousand
  people chose stands there once. It learns that somebody here wants to hear of these people, and with few
  users it can guess who. If a relay takes only a few subscriptions, these questions wait or end first:
  the diagnostics then have `not-covered` for `post`, and answers and messages come as before. Raise its limit for the
  gateway if it is yours.
- **How much**: 50 people for each registration (`limits.max_authors`), ten changes of the list a minute, and
  `MAX_AUTHORS_TOTAL` (10000) names on all lists together; a list that brings more gets `503 capacity`. Somebody on
  two lists counts twice, or whoever adds a name could find out whether others have it. A relay is asked for each
  person once: five thousand of them take about six questions of 64 KiB.
- **Metrics**: `nostr_push_post_authors` (names on all lists) and, only with a `METRICS_TOKEN`,
  `nostr_push_post_authors_waiting` (people a relay has no room for, added up over the relays). `outcome="queued"` of `nostr_push_events_evaluated_total` counts these
  pushes with all others. A post that many want is judged in a queue of its own, so an answer that comes after it does
  not wait for it. They do not count for `/healthz`, and a relay that lags behind with them is in no `cursor_lag`.

**Turned off again**, whoever has `post` on keeps it in their settings, their list stays, and no relay is asked for
anybody. Turned on once more, it begins from then on. `nostr-push-admin clear-authors` deletes the lists; apps send
them again when they see that the count is not theirs.

## NIP-9A callbacks

[NIP-9A](https://github.com/nostr-protocol/nips/pull/2194) turns the direction round: a relay
calls the gateway when something for a user comes in. The gateway needs no connection to that
relay, and gets protected events too, because the relay itself decides whom it tells what.

`ACCEPT_NIP9A=1` turns it on. It is off by default, and a gateway that leaves it off stays exactly
as it is. Turned on:

- **The gateway takes events of other relays for its registered users**, also one that so far
  only read its attached relay. Which relays, each user decides: their client names them
  (`relays.nip9a`) and registers the gateway there with an event the user signs. Nothing comes for
  users whose client does not ask, and no relay but those named is let in.
- The metadata says `accepts_nip9a: true` and `limits.max_nip9a_relays` (`MAX_NIP9A_RELAYS`, 10 by
  default, for each subscription; more get `429 limit`).
- Each subscription gets one secret address for each such relay, `<api>/9a/<secret>`, shown in
  `callbacks` of its Settings. Whoever knows it can post in the relay's name. The database holds a
  hash and a random number; the secret is made from the latter with `GATEWAY_SECRET_KEY`, so a
  copy of the database gives none away. **A reverse proxy in front of the gateway writes the path
  into its access log: cut it before `/9a/` there**, or leave these requests out. The gateway
  itself logs no paths, and its metrics know only `/v1/9a/:secret`.
- A relay asks once for proof that the address wants its calls (`GET ?challenge=`). The user's
  diagnostics show `callback-pending` until then and `callback-verified` afterwards. A relay that
  never asks stays pending, and its events ring all the same. Calls and
  challenges to a known address do not count toward `RATE_LIMIT_PER_MINUTE`, because a relay calls
  for all its users from one address on the network; those to unknown ones do.
- An address answers `404` once the user has removed the relay, or the subscription is deleted or
  expired, and the relay deletes the registration. The relay added again gets a new address.
- **What a relay posts** (`src/inbox.ts`) gets its `200` once the body is stored, and is worked off
  after that, for each address in the order it came. What a restart finds stored is worked off first,
  and an event rings once for each registration, however often and from wherever it comes. It is
  checked as strictly as one the gateway reads itself: id, signature, a `p` tag for the user, then
  their settings and mutes. One that comes more than an hour after it was written is dropped, but
  for closed messages, whose dates are blurred on purpose.
- **Names and text** (`src/relay/asker.ts`). The relay has not said whether the public may read the
  event. If the user's client allowed it (`refetch: true` for that relay), the gateway asks the relay
  for that one id as anybody could: found means public, and the push names the sender and shows the
  text; if not, or after 3 seconds, it goes out without. So comes an event the relay left out of its
  call. The connection closes 30 seconds after the last question, 20 are open at once at most, and
  the gateway never signs in there. It goes to public `wss:` addresses only, whatever
  `ALLOW_PRIVATE_RELAYS` says, because users name these relays. A relay that gave no answer is left
  alone for 30 seconds; pushes from it carry no names meanwhile. An attached relay that calls is
  asked without that consent, on the connection there is.
- **When a relay's calls are wrong** the user's diagnostics show `callback-degraded` and say why: the
  relay goes by another name than the registered one, leaves events out that cannot be had, or sends
  what does not verify or is not for the user. The next event that is in order ends it.
- The bodies are events, private ones among them, and stand in the database until they are worked
  off: normally for less than a second. One that lies there for 50 minutes is dropped, at the next
  start if the gateway was stopped meanwhile, and the user's diagnostics show a `gap`. A backup
  holds those that wait at that moment. They leave `gateway.sqlite-wal` beside the database with the
  clean-up each minute.
- After more than an hour in which the gateway took no calls, stopped or with the switch off, each
  registration with such relays shows that time as a `gap`: what relays send again by then is too
  late to be told.
- Limits: 256 KiB for a body (`413`); 60 a minute for each address, 120 at once (`429` with
  `Retry-After`); 1 MiB waiting for each subscription, after which, or when the disk is full, its
  relays get `503` and come again. Nobody can use up the room of others. What all may take together
  follows from the number of subscriptions, which `MAX_SUBSCRIPTIONS_TOTAL` caps.
- Where `PUSH_ORIGINS` is not set, a browser's new push address has to be confirmed first
  (`pending_activation`). What relays bring until then waits and rings afterwards.
- **Metrics**: `nostr_push_callback_bodies_received_total` counts what came,
  `nostr_push_callback_bodies_stored_total` what was taken in, and
  `nostr_push_callback_bodies_waiting` what is stored and not worked off yet: more than a handful
  for minutes means a fault, which the log names, a relay that leaves its events out and does not
  answer, or a subscription that is not activated. `nostr_push_callback_bodies_dropped_total` counts
  by `reason` what was dropped before settings and mutes were looked at: `other_relay` (the body
  names another relay), `inactive` (the subscription is `gone`), `no_event`, `invalid` (id or
  signature wrong), `not_addressed` (no `p` tag for the user), `too_old` (it waited for 50 minutes).
  None names a relay or a person.

**Without an attached relay.** With the switch on, `ATTACHED_RELAYS` may be empty: the gateway then
opens no connection to a relay but for the questions above. Direct messages need
`DM_NOTIFICATIONS=1` there; with an attached relay they need its read policy, also those that other
relays call with. `/healthz` answers `200` as long as the database takes what relays
bring; whether one calls at all it cannot know. A gateway with an attached relay keeps its
`/healthz` as it is, whatever happens to the calls.

**Turned off again** (`ACCEPT_NIP9A=0`), the gateway keeps the addresses and answers `503`, so that
relays keep the registrations; Settings name `nip9a` in `unsupported`. Turned on, all of them work
as before. **A new `GATEWAY_SECRET_KEY`** gives every callback a new address: the old ones answer
`404`, and pushes from those relays come back when the user's client has registered the new ones.

## Outside relays

`WATCH_EXTERNAL=1` lets the gateway read relays it does not belong to: well-known ones the operator
names (`FALLBACK_RELAYS`), and the relays each user reads (the `kind:10002` their client sends along).
`ATTACHED_RELAYS` may then be empty. The switch is off by default, and a gateway that leaves it off
stays exactly as it is. None of these relays has agreed to anything, so (GUIDE §1.14):

- **The gateway never signs in there.** It gets what anybody gets, and what such a relay shows is
  public: pushes carry names and text. (A gateway for one person may sign in as this person, on
  connections of their own: see below.)
- **It asks a relay about a user only if that user's registration turned the source on**:
  `relays.fallback` for the operator's list, `relays.nip65_read` for the user's own. Both are off unless
  a client asks. **Registrations that are stored stay as they are** when you turn the switch on or
  add relays to a list nobody asked for: no connection is opened until a client changes `relays`.
  Whoever has `fallback` on follows the list as you change it.
- **It tells a relay little.** There are three kinds of questions: without reposts and reactions, with them,
  and with zaps too, for whoever has these on. With `POSTS=1` there is one more, for new posts by the people
  whom somebody here chose. Everything else is sorted in the gateway. A
  relay still sees which keys are watched from this address.

How it goes:

- **One connection for each relay, for everybody**, opened when the first registration wants it and
  closed ten minutes after the last one left. The gateway reads the first `MAX_READ_RELAYS` (6,
  advertised as `limits.max_read_relays`) of a user's list, and `MAX_EXTERNAL_RELAYS` (200) in all. At that
  cap the fallback relays keep their places, and the relay most registrations want gets the next free
  one. What is not read stands in the user's diagnostics as `not-covered`, with the reason.
- **After a start** twenty relays catch up at once, the fallback relays first.
- **A new list of relays** counts at once when the client sends it, and is asked for once a day on the
  relays the registration uses, with follows and mutes, in one question for many people. The new relays
  are read before the old ones go.
- **An event rings once**, however many relays bring it, and its signature is checked once. An id
  counts as known only after that check, so a forged copy that comes first does not hide the real one.
- **A relay that is full** keeps whom it has. Others wait as `not-covered` and get in when somebody
  leaves.

Manners towards the operators of these relays:

- **They can see who asks.** Every request carries
  `User-Agent: nostr-push-gateway/<version> (+<GATEWAY_ORIGIN>; <OPERATOR_CONTACT>)`, and the page at
  `GATEWAY_ORIGIN` says what this is, for whom, and how to be left out. Without a contact the gateway does
  not start in this mode. An attached relay then sees the same user agent.
- **A no is heeded.** After HTTP `403` or `429`, an answer with `Retry-After`, the close codes `1008` and
  `1013`, or `blocked`, `rate-limited` or `restricted` in a `CLOSED` or `NOTICE`, the gateway waits 30
  seconds, then twice as long each time up to an hour, and as long as `Retry-After` says, up to a day.
  After ten refusals in a row it asks once a day. While it waits it asks nothing new there, not even
  whether the relay is alive. The users of the relay see `rejected` with its words. A relay that refuses only
  the question for messages (`EXTERNAL_DM`) is still read for posts.
  These waits are kept in memory: a restart begins anew.
- **`auth_required` or `payment_required`** in a relay's description: it is not connected to, and its
  users see `auth-required` at once.
- **`BLOCKED_RELAYS`** are never asked, whoever names them ("this relay does not want to be watched"),
  also in another spelling of the address.
- **A relay that is away** is tried less and less often, at the latest every hour, and after three days
  once a day; then its users see `not-covered`.
- **At most five connections** go to one host or network address, whatever names lead there. Relays that
  share the address of a large proxy share this bound too: the sixth waits as `not-covered`.

What strangers can do is bounded, since a key costs them nothing:

- **Registrations**: 10 new ones an hour for each client address (`MAX_CREATES_PER_CLIENT`) and 300 for
  each push origin (`MAX_CREATES_PER_PUSH_ORIGIN`), then `429 rate` with `Retry-After`; 2,000 in all
  unless `MAX_SUBSCRIPTIONS_TOTAL` says otherwise, then `503 capacity`. Whoever is registered comes back
  freely. Many phones of one mobile network can share an address: raise the first bound if people
  meet it. `PUSH_ORIGINS` has to be set.
- **Relays that are none**: only `wss:` on public addresses, checked at each connection. Twenty addresses
  an hour that never answered before are tried for all users together (`MAX_NEW_RELAYS_PER_HOUR`), and one
  that does not answer like a relay three times is left alone for a day.
- **Floods**: a relay may bring 50 events and 1 MB a second, and 256 KiB in one event. What nobody asked for
  is dropped before its signature is checked. A relay that brings too much is read more slowly, and one
  that keeps it up for a minute is left alone as after a refusal. Answers to questions have a bound of
  their own, or an outage could not be caught up with: 30,000 events at once, and after them 50 a second
  too. So a real rush of more than that from one relay comes late, but it comes, and a relay that never
  ends its answer brings no more than any other: at most about 4 million events a day, or 1 GB.

One relay that floods, measured next to a relay that brings a post every 50 ms (ten seconds each, from
the relay's sending to the push at the push service, on a laptop that had other work as well):

| The other relay sends | Median | Worst |
| --- | --- | --- |
| nothing (five runs) | 5 to 11 ms | 25 to 111 ms |
| events nobody asked for, as fast as it can | 6 ms | 47 ms |
| events with forged signatures | 5 ms | 8 ms |
| events of 300 KB | 6 ms | 46 ms |
| messages of 4 MB | 10 ms | 90 ms |
| 4,000 real posts in answer to a question | 11 ms | 109 ms |

What fits one relay, measured with a fake one on a laptop. Five of its subscriptions stay free for
the probe, for lists, and for asking on after an outage:

| Relay | Reckoned | Measured |
| --- | --- | --- |
| 8 subscriptions, messages of 131,072 bytes | 3,000 people | 3,000, in 3 questions of 1,000 people (67,524 bytes each) |
| 8 subscriptions, messages of 65,535 bytes | 2,910 (970 in a question) | 2,898, in 3 questions of 966 |
| 20 subscriptions, messages of 131,072 bytes | 15,000 people | 15,000, in 15 questions |

So the length of a message decides as well: 1,000 people in one question need a relay that takes more
than 65,535 bytes. Where a relay does not say what it takes, 20 subscriptions and 65,536 bytes are
assumed; `RELAY_LIMITS` holds for fallback relays too. With 5,000 people registered the gateway was up
in 0.2 s and those who fit were caught up 0.3 s later; with 16,000 it took 0.6 s and 1.8 s. When
somebody comes to a full relay or leaves it, everything else waits for a moment: 0.15 s with 5,000
people, 0.6 s with 16,000. 5,000 events for one user after three days away were read in 5 s and rang as
three pushes and one summary; if reading takes longer than a minute, there is one summary for each minute.

**Direct messages** are a switch of their own, `EXTERNAL_DM=1`, off by default. Many relays give
closed messages to nobody but the signed-in recipient, and answer everybody else with nothing. Turned
on, the gateway asks only the relays of a user's `kind:10050` (`relays.dm_relays`). The diagnostics
say `unverified` until a message really came and `auth-required` where the relay asks for a sign-in; a
relay that stays silent never counts as covered. Without the switch, an attached relay or
`ACCEPT_NIP9A`, `dm` is not among the categories.

**Health and metrics.** An outside relay never makes `/healthz` red, because restarting the gateway
does not bring it back. `nostr_push_outside_relays{state}` counts them (`caught_up`, `catching_up`,
`disconnected`, `left_alone` after a refusal, a flood or long silence, `waiting` for a place or a turn),
and `/healthz` has the same numbers under `outside`, beside an answer they do not change.
`nostr_push_outside_unplaced_reqs` counts the registrations that wait at full relays,
`nostr_push_outside_events_received_total` and `nostr_push_outside_events_dropped_total{reason}` what
came and what was thrown away at once (`too_long`, `late` for a question closed meanwhile, `unasked`,
`invalid`). The other relay metrics have
one label, `external`, for all relays that users name, and the log names none of them; fallback relays
appear by name.

**Turned off again**, the gateway closes these connections and keeps the settings; clients see the
sources in `unsupported`.

How to run one: **Running a general gateway**.

## Bridges of phone apps

A phone app gets its pushes through the [bridge](../bridge/README.md) of whoever publishes it. A
bridge named in `PUSH_ORIGINS` with `"proof": true` is taken as it is: each registration carries a
`bridge_proof`, which the gateway checks against the bridge's key document. It takes both versions of
the proof (`blinded_proof` in `features`); with version 2 the bridge does not learn whose phone it is.

`ACCEPT_BRIDGES=1` also takes bridges that no entry names, so that an app can offer this gateway
without asking you first (`bridges` in `features`). It is off by default, and needs `PUSH_ORIGINS`:
without that every origin is accepted already. Turned on:

- **What gets in.** An endpoint on the default port whose host serves
  `/.well-known/nostr-push-bridge.json`, with a proof by a key of that document for this very endpoint,
  gateway, person and phone. Without a proof an unknown origin gets `422 endpoint` as before, so for
  browsers nothing changes. The subscription starts as `pending_activation`: nothing but the
  activation push goes out until the app has sent its code back.
- **What a stranger can do with it.** They can have the gateway ask a host they name for this one
  document. It goes to public addresses only, follows no redirect, reads 16 KiB, waits 15 seconds,
  and looks at 10 new hosts a minute for each client address and 60 in all. A host that did not
  answer is left alone for a minute. Whatever was wrong there, the answer is
  `503 bridge_unavailable`, so nobody learns from it what is in your network. Nothing is pushed to a
  host without the document.
- **What they can hold up.** Whoever owns a domain has any number of hosts, and each can take a push
  and be slow to answer. So all hosts that `PUSH_ORIGINS` does not name share 8 of the 32 pushes on
  their way at once: the pushes of browsers and of the bridges you listed always have the rest. The
  other bridges nobody listed do wait behind such hosts. Put the domain into `REFUSED_HOSTS`, and the
  bridges you know into `PUSH_ORIGINS`.
- **What is bounded.** 300 activation pushes an hour may be unanswered at one bridge
  (`MAX_PENDING_PER_BRIDGE`), and 5 at one endpoint; more get `429 rate` with `Retry-After`. The
  numbers are kept in memory. How many people register in all is what `MAX_SUBSCRIPTIONS_TOTAL` caps.
- **Which ones came** stands in the log (`subscription created` with `host`) and in
  `nostr-push-admin list`. To keep one out put its host into `REFUSED_HOSTS`; everything below that name
  is refused as well, and at the next start the subscriptions there become `gone`. The list holds
  for every endpoint that `PUSH_ORIGINS` does not name, also with the switch off.
- **Turned off again**, new registrations are refused and those that exist go on as before, also when
  their bridge refuses the gateway's key for a while. `REFUSED_HOSTS` ends them.

**If you run a bridge as well.** The gateway knows person and handle (it stands in the endpoint), the
bridge handle and phone. Whoever has both tables can join them by the handle; a blinded proof only
helps against a bridge that somebody else runs. So keep them apart, and say it to your users: a
process, database, secret key, `LOG_SALT`, `METRICS_TOKEN` and backup of its own for each, and **no access
log in front of either**, because a phone that registers talks to both within seconds, from one
address. The [bridge's README](../bridge/README.md#what-it-learns-and-running-a-gateway-as-well) has the
list, and words for the users.

## REQ batching

Relays cap subscriptions per connection (strfry's default is 20; some operators set more), so
the gateway does not open one REQ per subscription. It follows the `batch()`/`chunk()` model of
rx-nostr (GUIDE §1.13):

- Changes are collected for `REQ_BATCH_WINDOW_MS` (default 250; 0 sends at once). Logical REQs
  with the same kinds share a filter (`#p` merged, at most `REQ_MAX_PUBKEYS_PER_FILTER`
  pubkeys, default 100; `since` the smallest); filters are packed into wire REQs under the
  relay's `max_filters` and `max_message_length`, one filter group per wire. Filters carry
  only `kinds`, `#p` and `since`. Each event goes only to the subscriptions whose own filter it
  matches (kind, `p` tag, and `created_at` at or after their own `since`), and an `EOSE`
  covers only the subscriptions of its wire, so checkpoints, gaps and diagnostics stay per
  subscription.
- Limits per relay and field: `RELAY_LIMITS` for that relay, else the relay's NIP-11
  `limitation` (fetched at start and on a reconnect after an hour, under the same network
  rules as the socket; `RELAY_NIP11=0` turns it off), else `RELAY_LIMITS["*"]`, else
  `max_subscriptions` 20, `max_filters` 10, a result cap of 100 and `max_message_length`
  65536. Subscribing never waits for NIP-11. The privileged connection keeps one subscription
  for the liveness probe, the anonymous one also `ANON_LOOKUP_CONCURRENCY` (default 4, fewer
  under a low limit) for anonymous reads by id, which queue beyond that, and one for the users'
  lists (from `max_subscriptions` 4). An outside relay is never asked for single ids; there
  three are kept for asking on (below). A relay that refuses
  REQs past an undeclared limit with text naming it (`CLOSED`, or strfry's `NOTICE "too many
  concurrent REQs"`) has its limit learned for the connection's lifetime. A dialed relay's
  text is withheld, so set `RELAY_LIMITS` for it. An effective `max_subscriptions` of 2 or
  less leaves no room for a wire REQ besides the probe and lookups and is not supported.
- New subscriptions go into new wire REQs; open ones are rebuilt only when the budget is
  short (the wires with the fewest live subscriptions first, and only if that places a waiting
  subscription), when removed entries dominate, when a merged answer was truncated beyond what
  asking on brings (below), or when NIP-11 lowered a limit. A REQ the subscription's coverage does not need (the anonymous public one when the
  privileged one covers every public kind) reports no truncation `gap`. A wire of one user with several kinds
  sets counts as merged. Retired wires are `CLOSE`d before their replacements are sent. A moved
  subscription keeps its state if its wire had not reached `EOSE`, and is re-sent from its own
  checkpoint otherwise (its diagnostics show `subscribed` until the new `EOSE`).
- **Coming back.** A relay returns the newest events up to its cap, often 500 or fewer, and does
  not say what it left out. An answer that reached the cap is asked on for
  (`src/relay/pages.ts`): the same question with `until` at the oldest event received, up to five
  times (`nostr_push_req_pages_total`), one or more of the places kept for anonymous reads being
  used for it. New events ring meanwhile, and the checkpoint waits. Under a cap of 500 this brings close to
  3,000 events for each question. If there are more, or the relay ignores `until`, the question is
  split, in halves if the cap learned so far needs more room than there is; if not even two fit,
  what was not reached is reported as `gap`. A cap NIP-11 declares only after the replay reports the
  windows of the merged replays it would have cut, even ones retired meanwhile.
- Subscriptions that do not fit wait (`nostr_push_relay_unplaced_reqs`) and are placed when
  room frees up. While AUTH is failed or unanswered, privileged wires whose `EOSE` did not
  count are not rebuilt, so a new subscription may wait until the AUTH `OK` or a reconnect.
- The question for lists names all registered users who need one (`authors`), one question at a time:
  after a start the lists as they are, for a quarter of the result cap of users at once, then one
  that stays open for changes; it is sent again when a user comes or goes and after a reconnect. A
  refusal waits 15 s, doubling to an hour, and touches neither health nor diagnostics. A relay that
  refuses any question for their number gets no question for lists for a day, then one again: set
  `RELAY_LIMITS` where a relay does not declare its limit.
- Logs about planning carry the relay URL and counts only.

## Attached relay (read grant)

The gateway pubkey must be a privileged reader on each attached relay: after NIP-42 `AUTH`
as that pubkey, the relay serves AUTH-gated events addressed to registered users. Stock
strfry cannot do this; the reference approach is a patched strfry with a configured list of
privileged reader pubkeys (GUIDE §2.1). The relay must disclose the grant in its terms and
NIP-11 `description`, and advertise `push_gateway`.

**Dial URL.** If the relay honours the grant only on an internal network (GUIDE §2.1), set
`RELAY_DIAL_URLS` to a JSON object mapping the attached relay's public URL to the address the
gateway should dial, e.g. `{"wss://relay.example.com/":"ws://relay-internal:7777"}`:

- The public (canonical) URL stays the relay's identity everywhere: the NIP-42 `relay` tag,
  the `Host` header of the WebSocket upgrade, `attached_relays`, checkpoints, payload `relay`
  hints, diagnostics, `/healthz`, metrics labels and logs. The dial URL is only the socket
  target (scheme, host and port; a path, query or fragment is refused) and is never logged or
  reported. The upgrade request keeps the canonical path and query, so a path-routed relay
  sees the same request target as from a public client.
- Free-form refusal text from a dialed relay (the reason in `OK` and `CLOSED`) may name its
  internal endpoint, so the gateway keeps only the NIP-01 prefix (`auth-required:`,
  `restricted:`, …) and replaces the rest with `relay message withheld` in logs and
  diagnostics.
- The dial URL is trusted operator configuration, an explicit exception to the endpoint rules:
  it may resolve to private addresses. `wss:` may go anywhere (TLS is verified against the dial
  host name, so its certificate must cover that name); `ws:` is allowed only to internal
  addresses: RFC 1918, loopback, link-local, IPv6 ULA (an IP literal is checked at startup, a
  host name on every connect). The canonical URL must be `wss:`. Push endpoints, bridge key fetches and relays without a dial URL keep
  the private-address rules; `ALLOW_PRIVATE_RELAYS` is not needed and stays off.
- The gateway fetches NIP-11 only for its `limitation` (REQ batching), from the dial URL's
  scheme, host and port with the canonical path, query and `Host`, like the socket. The
  disclosure and `push_gateway` back-link (GUIDE §2.2) are what public clients see, so they are
  checked against the public URL, never the dial URL.
- Config errors name the relay, never the dial URL.

The integration tests run against an in-process relay (`test/support/relay.ts`) that
implements NIP-01, NIP-42 and such an allowlist, because a patched strfry image is not
available in CI.

## Running a public gateway

- **Capacity.** `MAX_SUBSCRIPTIONS_TOTAL` and `MAX_PUBKEYS_TOTAL` cap the stored
  subscriptions and their distinct pubkeys gateway-wide (0, the default: no cap). Every status
  counts (a `gone` subscription can be revived without a new row). A create past a cap gets
  `503 capacity` with `Retry-After: 3600`, logged with the count only. It is not `429 limit`,
  which tells a client that its own account is full and to delete stale subscriptions; clients
  treat a `503` as try later (the SDK: `retryLater`). Re-creating a
  stored endpoint and reviving a `gone` subscription always pass, and a pubkey that already has a
  subscription may add more up to `MAX_SUBSCRIPTIONS_PER_PUBKEY`. The caps are not advertised.
- **Rate limit.** `RATE_LIMIT_PER_MINUTE` (default 600) per client address on every route (CORS
  preflights, unknown routes and wrong methods are not counted);
  over it, `429 rate` with `Retry-After: 60`. Behind a reverse proxy set `TRUST_PROXY=1`, or
  every client shares the proxy's address. The client is then the last address in `X-Forwarded-For`.
  Where a hosting platform names it in a header of its own, give that name: `TRUST_PROXY=fly-client-ip`.
- **Health, metrics, and what a monitor outside asks.** Three addresses answer without a
  signature, each for somebody else. Behind a reverse proxy pass on only the first and the API
  (`/v1/`, or `GATEWAY_API_PATH`), with `WATCH_EXTERNAL=1` also the page at `/`; a proxy that refuses
  the other two from outside is set up as meant.

  | Address | For whom | What it says |
  | --- | --- | --- |
  | `/.well-known/nostr-push.json` | everybody: clients read it first, and so can a monitor outside | `200` with the public description: name, certificate, proxy and process work. It stays `200` when a relay is away |
  | `/healthz` | the machine itself: the image's health check, an orchestrator, a monitor in the same network | `200`, or `503` while posts from an attached relay do not arrive (without one: while the database cannot be written). Restarting the gateway does not bring a relay back |
  | `/metrics` | a Prometheus in the same network, with `METRICS_TOKEN` if anybody else reaches the port | counters and gauges. On a small gateway they show when somebody got a notification, so one for one person never shows them without the token |

  `HEAD` works where `GET` does. To see from outside whether posts arrive, register a device of
  your own and ask for its diagnostics with its token (`GET /v1/subscriptions/<id>/relays`):
  `readiness.public` is `ok`.
- **Metrics access.** `GET /metrics` is open unless `METRICS_TOKEN` is set (at least 16
  characters): then it needs `Authorization: Bearer <token>` (compared in constant time, `401`
  otherwise). `PRIVATE_MUTES=1` refuses to start without it, because on a quiet gateway the
  delivery counters can show whether one event was muted. With `MODE=personal` it is closed without it:
  the counters would tell anybody when this one person gets a message.
- **HTTP metrics.** `nostr_push_http_requests_total{route,method,status}`: the route is the
  registered pattern (`/v1/subscriptions/:id`, never an id; `unmatched` for none), so `429`s
  from the rate limit and from limits show per route.
- **Admin CLI** (`nostr-push-admin`, `dist/admin-main.js`; no HTTP admin surface but the setup page of **A
  gateway for one person**, which has commands of its own): `stats`,
  `list [--pubkey <hex>]` (one JSON line each, endpoint origin only), `delete <id>...` or
  `delete --pubkey <hex>`, `clear-private-mutes` and `clear-authors`, on `--db <path>`, else `DB_PATH`. Safe while the gateway runs (SQLite
  WAL, busy timeout): a deleted subscription answers `404` at once and is taken off the relays
  at the next maintenance run (60 s). It is gone from the database and from the `-wal` file beside
  it, from the latter a minute later if a backup was just being made. Deleting does not keep anyone out: a client re-creates a
  missing subscription in the foreground (the SDK's `repair()`, or `upkeep.autoRepair`); use
  `ACCESS=closed` for that.
- **Private mutes** (`PRIVATE_MUTES=1`, default off; `src/private-mutes.ts`). The gateway then
  advertises `private_mutes: true` and takes a NIP-44 v2 payload from the user to the gateway
  `pubkey` (the `GATEWAY_SECRET_KEY` key) in create and PATCH (a re-create ignores it). It
  decrypts it to check it (a JSON array of tags; `400 bad_request` with a fixed message, or `400
  too_many` over `max_mute_entries` `p` tags) and stores the ciphertext only. At match time the
  `p` tags mute their senders, in addition to explicit mutes and the public list, decrypted
  lazily into a bounded in-memory cache. Other tags (words, hashtags, conversations) are ignored,
  although `preferences.mutes` lists them for the public list. Nothing of a payload or its
  plaintext is logged, echoed, counted per user or shown in diagnostics or `admin list`.
  Operators can read these lists, so say so in the terms. Needs `METRICS_TOKEN` (see Metrics
  access).
  - **Key.** The same key as NIP-42 AUTH (the NIP has one gateway `pubkey`). Back it up
    encrypted, apart from database backups: a database copy alone does not reveal private
    mutes. A new key clears every stored payload on the next start (logged as a count); SDK
    clients see the new `pubkey` and send theirs again.
  - **Turning it off** (`PRIVATE_MUTES=0`) stops advertising and applying them and keeps the
    payloads, so turning it on again restores them. `nostr-push-admin clear-private-mutes`
    deletes them all (prints the count). SDK clients send theirs again after they have seen the
    feature off or the key change; others only after a signed read of their settings.
- **Docker.** `packages/gateway/Dockerfile`, built from the repository root:

  ```sh
  docker build -f packages/gateway/Dockerfile -t nostr-push-gateway .
  docker run -d --env-file gateway.env -v nostr-push-data:/data -p 8080:8080 nostr-push-gateway
  docker exec <container> node dist/admin-main.js stats
  ```

  Multi-stage (`pnpm deploy --legacy --prod` after building `@nostr-push/protocol`, whose
  `dist` the deploy copies), runs as the image's `node` user with the application read-only,
  and keeps the database in the `/data` volume (`DB_PATH=/data/gateway.sqlite`: an env file
  made from `.env.example` must leave `DB_PATH` out). Where a host mounts the volume for root alone,
  start it as root (`--build-arg START_AS=root`, or `-u 0`): it gives `/data` to `node` and goes on
  as that user before the program begins. Nothing is
  baked in: keys and `LOG_SALT` come from the environment at run time (a personal gateway makes its own), and `.dockerignore`
  keeps `.env` files and databases out of the build context. The health check calls `/healthz`.
- **Backup.** `sqlite3 gateway.sqlite "VACUUM INTO '/backup/gateway-<date>.sqlite'"` from a
  separate connection is safe on the live database (the image has no `sqlite3`; there, use
  Node's: `docker exec <container> node -e 'new (require("node:sqlite").DatabaseSync)("/data/gateway.sqlite").exec("VACUUM INTO \x27/data/backup.sqlite\x27")'`): it reads one consistent snapshot in a
  read transaction (WAL: the gateway keeps writing; the WAL only grows until the backup ends)
  and writes a compact copy with no `-wal` file. Write to a new file on the same machine, then
  check it (`PRAGMA integrity_check`) and sync it before moving it off the host. Restoring an
  older copy repeats some notifications and loses later changes: see GUIDE §1.4 ("Restoring an
  older copy"); restore with the gateway stopped, remove the old `-wal` and `-shm` files next
  to the restored database, and in the image make the restored file writable by its `node`
  user (uid 1000).

## Running a general gateway

An instance of its own that belongs to no relay and watches well-known public ones, for the users of an
app or for anybody ("Outside relays" says how it behaves there). In
[`examples/general`](examples/general) are a compose file for one container with one volume, a
`Caddyfile` for TLS in front of it, and the settings that matter:

```sh
cd packages/gateway/examples/general
cp gateway.env.example gateway.env   # fill it in; never commit it
docker compose up -d --build
docker compose exec gateway node dist/admin-main.js stats
```

The proxy passes on `/`, `/v1/` and `/.well-known/nostr-push.json`, hands the client's address on
(`TRUST_PROXY=1`), and keeps no access log. "Running a public gateway" holds here too: metrics, backups,
the admin tool. If your firewall asks: the gateway needs outbound `wss:` to any public address, and `https:`
to relays and push services, with `ZAPS=1` also to the servers of lightning addresses.

**Which relays to watch.** `FALLBACK_RELAYS` are read for everybody who turned them on, all the time. So
take few, three to eight, that many of your users write to: an event has to reach one of them, not all.
Good ones let anybody read without a sign-in, keep posts for a few days, and allow 20 subscriptions
and messages of 128 KB (their NIP-11 says so; the table under "Outside relays" what fits). **Ask each
operator first**: thousands of keys in one question every day are more than most clients ask. A letter
one can send:

> Subject: May our push gateway read from [relay]?
>
> Hello,
>
> we run a push gateway for Nostr at https://push.example.com. It rings people's phones and browsers when
> somebody replies to them, mentions, reposts or reacts to them, or sends them a zap, for those who ask for it
> in their app.
> We would like to add [relay] to the relays it watches for all of them. Is that all right with you?
>
> What you would see: one connection from [address], open all the time, with the user agent
> `nostr-push-gateway/[version] (+https://push.example.com; [contact])`. It has a few subscriptions with up
> to 1,000 public keys each (`#p`, kinds 1, 6, 7, 16, 1111, 9735 and 30023), one empty question a minute to see
> that the connection lives, and once a day a question for these people's public lists. For [number] people
> that is about [number × 20] events a day. [With `POSTS=1`: People can also choose somebody whose new posts
> ring. For that there are a few more such subscriptions (`authors`, kinds 1, 6, 16, 1111 and 30023), up to 5,000
> keys in all; they are the first to go where you allow only a few.] It never signs in and never writes. It keeps to the limits in
> your NIP-11 document and backs off when you answer `rate-limited:`, `429` or `Retry-After`.
>
> The gateway is open source: [address of the source]. If you would rather not, or change your mind
> one day, write to this address, and it stops asking your relay the same day, for everybody. If our
> requests are ever a burden, block them first and write later: the gateway takes a block for an answer.
>
> Thank you for running a relay.

No answer is no yes: leave the relay out of the list. Whoever has it in a list of their own can still turn
that on for themselves.

If they said yes before you set `POSTS=1`, tell them: it asks about people who are not your users.

**When an operator says no**, or complains: take the relay out of `FALLBACK_RELAYS`, put its host into
`BLOCKED_RELAYS`, restart, and tell them that it is done. From then on nobody can have it asked, and its
users see "this relay does not want to be watched". The gateway does not start with a relay in both
lists. Read what comes to `OPERATOR_CONTACT`: it is the only way to reach you.

**Updating.** Get the new source, then `docker compose up -d --build`: it stops the old one and starts the
new one on the same volume. Nothing is lost meanwhile: what relays got in between is read after the
start, and what was already told is not told again. That holds for an outage of up to four days, as
far as a relay still has the posts. Clients that register or change something in these seconds try
again later. Copy the database first (**Backup**): a new version may upgrade it, and an older one may not
work with it then. An update turns on nothing that is new; "Categories an app has to ask for" has what
you may want to add to `gateway.env`.

**What it costs**, measured with 100 fake relays on the same machine (a laptop with an Apple chip;
each relay answers after 100 ms, without TLS). Each person is watched on two fallback relays and four
of their own, gets 20 events a day, and three of the relays bring each event:

| | 1,000 registrations | 10,000 registrations |
| --- | --- | --- |
| Memory, right after a start | 190 MB | 640 MB |
| Memory, later | 150 to 215 MB | 280 to 540 MB |
| Processor, waiting | 2 % of a core | 2 to 5 % of a core |
| Processor for one event, with its push | 2.4 ms | 2.7 ms |
| Events received in a day | 60,000 | 600,000 |
| That is, at 650 bytes for one (with 1 KB: 60 and 600 MB) | 39 MB | 390 MB |
| Processor for a day's events | 50 seconds | 9 minutes |
| From the start until everybody is watched again | 1.6 s | 5 s |
| Database, with the ids of four days' events | 20 MB | 200 MB |

Real relays are further away: twenty catch up at a time, and one that does not answer holds its turn
for up to a minute. The compose file gives it 512 MB, enough for the 2,000 registrations it takes unless
told otherwise. For 10,000 give it 1 GB. The disk matters more than the processor: every push is safely
written before it is sent.

**What the operator can see**, and should say in the terms: the public keys of those who registered,
the relays they are watched on, whom they follow and mute as far as their settings need it, with zaps their
profile, with posts of chosen people whom they chose, the address of
their browser or phone at its push service, and when something came for them, with the ids of these
events for four days. Not what somebody reads or writes elsewhere, and nobody's closed messages. Names and
texts of public posts pass through and are not kept, but for those waiting to be pushed. The log has
no key, no address of a client and no event, and names no relay that a user brought; it has numbers and a
salted hash for each person. `nostr-push-admin list --pubkey <hex>` shows one person's registrations when
they ask for it.

**What the relays can see**: that this gateway watches these keys. A relay does not learn which
app somebody uses, what they turned on beyond "with or without reactions" and "with zaps", or what they read. With
`POSTS=1` it sees that somebody at this gateway wants to hear of certain people; who that is it can guess only
where a gateway has few users.

**Gateway and bridge in one hand.** Whoever publishes a phone app may run its bridge as well. Then keep the
two apart, as "Bridges of phone apps" says: whoever holds both databases can join a person to a phone.

## A gateway for one person

Most relays give a private message only to the one it is for, after a sign-in. A gateway for everybody
cannot sign in as its users, so it never sees their messages. One that serves **you alone** can: you give
it the right to sign in as you, and your phone or browser rings for messages and for posts that only
members of a relay read (GUIDE §1.15).

```sh
MODE=personal
# Your public key.
OWNER=npub1…
# Where your phone and your browser reach it. It has to be https:.
GATEWAY_ORIGIN=https://push.example.com
# Relays see it, and the page at GATEWAY_ORIGIN shows it.
OPERATOR_CONTACT=mailto:you@example.com
# Behind a proxy of your own.
TRUST_PROXY=1
```

That is all it needs. The switches of the other modes stay out: this one turns on what it needs, and does
not start with settings that say otherwise. `ATTACHED_RELAYS` and `PUSH_ORIGINS` may stay empty. Only `OWNER`
can register, ten browsers and phones at most, in a database that nobody else is in. A second account is
a second gateway, with a database and keys of its own.

**Where to run it.** [`examples/personal`](examples/personal) has a compose file with a proxy that gets its
certificate by itself (three lines to fill in), files for two hosting platforms, and what to do behind a home
connection, for an update, a backup and a move. Whoever wants to run gateways for others, one for each,
reads [this page](../../docs/hosting-for-others.md) first.

**Setting it up.** The program prints a code when it starts (`docker logs`). Open `/setup` at your address and
enter it. The page pairs your signer, shows your relays with what each of them does, and has the address of
the gateway to scan with your phone. A proxy in front has to pass on `/setup` and what is below it, beside
`/`, `/v1/` and `/.well-known/nostr-push.json`.

- The code works until a signer is paired, and each start until then prints a new one. After that the page
  opens with your signature (a browser with an extension that signs, NIP-07), or with a new code from
  `setup-code` below, which is good for an hour and for one time. Whoever is in stays in for an hour.
- The page says to nobody whose gateway it is before they are in. Five codes a minute from one address.
- Whoever has the code can see your relays, end the pairing and delete everything. They cannot give the
  right to sign in to anybody else: only a signer of `OWNER` can be paired.

The same without a browser, with the settings of the gateway in the environment (`docker exec` has them):

```sh
docker exec <container> node dist/admin-main.js status
docker exec <container> node dist/admin-main.js setup-code
docker exec <container> node dist/admin-main.js pair 'bunker://…'
docker exec -t <container> node dist/admin-main.js pair --relay wss://relay.example.com   # shows a code to scan
docker exec <container> node dist/admin-main.js unpair
```

**Its keys** (`GATEWAY_SECRET_KEY`, the VAPID pair, `LOG_SALT`) it makes itself at the first start, unless you
set them. They lie beside the database, in `/data/gateway.sqlite.keys` in the image, and only the
gateway's user can read them and the database. **Keep the volume.** With an empty one it is a new gateway:
each phone and browser has to register anew, the signer has to be paired anew, and the old gateway stays in
your signer's list until you take it out. **Back up both files together** (see **Backup** for the
database), or none: with one of them alone the phones have to register anew all the same. Treat the two
together like a password. The key of the pairing is in the database, sealed with a key from the other
file, so whoever has both can sign in to relays as you until you end that at your signer. They can
neither write as you nor open your messages.

**How your phone finds it, and why it can trust it.** Your app asks for the address, `https://push.example.com`,
typed or scanned from the page. There is nothing secret in the code: it is the address and nothing more. Your
app knows the gateway by its certificate, so do not go on if it warns you of that. The gateway knows you by
your signature: whatever somebody else asks for, they get `403 closed`. Nothing it says to the public names
you, neither its description nor its pages or its errors; `GATEWAY_NAME` and `OPERATOR_CONTACT` are public, so
do not write there who you are if you would rather not. A phone app gets its pushes through a bridge of
its publisher. Without `PUSH_ORIGINS` every bridge and every browser is taken, once the device has answered
a first push. If you set `PUSH_ORIGINS`, name the bridge there or set `ACCEPT_BRIDGES=1`.

In the client turn on direct messages, the relays of your list, those of your messages (`dm_relays`), and up
to ten more (`extra`). In the managed API of the SDK in this repository the first two are
`relaySources: { nip65Read: true, dmRelays: true }`; for `extra` an app needs `NostrPushClient`.

Your client can also offer zaps, quotes and posts of people whom you choose ("Categories an app has to ask for"). For zaps
the gateway asks the server of your lightning address once a day. For posts it asks your relays about the people
you chose, without a sign-in, but over the same address and beside questions that name you: a relay can
tell that you want to hear of them. `POSTS=0` takes the switch away.

**What to sign in with.** There are two ways, and only one of them at a time.

**A remote signer (NIP-46) is the better one**: your key stays where it is, you see what is asked for, and you
can take the right back. Pair it on the setup page or with `pair`, in one of two ways. Either the signer
shows an address (`bunker://…`) and you paste it; it brings the signer's relays along. Or the gateway shows
one (`nostrconnect://…`), as a code to scan and as text; then you name a relay that your signer uses, and
`SIGNER_RELAYS` can name some that the page proposes. The gateway asks the signer for the permission `sign_event:22242`, to sign in at
relays, and for nothing else. Do not allow it more, above all not `nip44_decrypt`: the gateway would not
use it, but whoever gets into its machine could open your messages with it. The gateway keeps the key
that the signer knows it by, sealed with `GATEWAY_SECRET_KEY`, the signer's key and its relays. Whoever
has the database *and* `GATEWAY_SECRET_KEY` can sign in as you until you end the pairing at the signer. A
new `GATEWAY_SECRET_KEY` ends it here.

**The other way is `OWNER_KEY_FILE`**, a file with your secret key (`nsec1…` or 64 hex digits). **Whoever
gets this file is you: they can write as you, read your messages, and nothing you do takes that back, for
ever.** So does whoever gets into the machine, or into a backup that holds the file. Try it with an
account made for that first, and think twice before you do it with yours. If you do:

```sh
umask 077; cat > owner.key      # paste the key, Enter, Ctrl-D: it is in no shell history
chmod 400 owner.key; sudo chown 1000 owner.key      # the user of the Docker image
docker run … -v "$PWD/owner.key:/run/secrets/owner.key:ro" -e OWNER_KEY_FILE=/run/secrets/owner.key …
```

The gateway does not start with a file that others can read, or with the key of somebody else than `OWNER`.
It takes no key from the environment, where every program and `docker inspect` shows it. It reads the
file once, into the part that signs sign-ins (`kind:22242`) and can sign nothing else. The key is not in the
database, so it is in no backup of that, and in no log.

**Where it signs in**: at the relays of your `kind:10050` when they send a challenge, and at the relays you
read (`kind:10002` or named by hand) if they refuse posts otherwise. Not at `FALLBACK_RELAYS`, nor at
relays that only call. Most relays show posts to everybody and get no sign-in for them. Each sign-in is on
a connection that asks for you alone; beside it stays the anonymous one. A post that the public may read
rings with name and text, any other one without. A message always rings without: the gateway cannot open
it.

**How often.** Once for each connection to such a relay, and one holds for as long as both ends are up. Ten
relays that want a sign-in ask your signer ten times when the gateway starts, and once more for each
connection that is lost: ten a day if each is lost once a day. Let the signer always allow this one
kind, and you see none of them. A relay that never has enough gets six at once, then one in ten minutes. One
that ends every connection after a minute and shows nothing without a sign-in therefore rings up to ten
minutes late; with `OWNER_KEY_FILE`, where nobody is asked, it does not.
A signer that is off is asked ten times for each relay on the first day, and four times on each day after
it. Each question runs out after five minutes, so there is one for each relay when it wakes, and two at most
if you tapped something meanwhile. Relays that show your messages without a sign-in ring all the time.

**The first time**, have the signer open. Messages count from the moment it is paired, or `dm_relays` is turned
on. If the first sign-in at a relay takes longer than a minute, a message that came there meanwhile may not
ring: most are dated up to two days too early, and cannot be told from old ones. Your client then
shows a `gap`.

**When it does not work** the diagnostics of your client say `auth-required` with the reason: "you have given this
server no signer", "your signer did not answer", "your signer cannot be reached" (none of its relays answers),
"your signer refused", or what the relay said. The setup page calls that "needs you". Posts that need no
sign-in go on ringing. "Send a test notification" and "Ask my signer again" on the page try at once: have the
signer open when you tap, an answer counts for 20 seconds. If it missed two questions about a relay within
the last five minutes, it gets the newer of them once more in place of a third. That one is too old to
sign in with, so another follows your answer at once. By itself the gateway tries after 5 minutes, then
twice as long each time, up to 6 hours, and after a "no" never. `nostr_push_signer_questions_total` counts how it went.

**To end it** with a signer, end the pairing, on the page or with `unpair`: the key it knew the gateway by is
deleted, and what was signed in closes at once, also while the signer is away. If the gateway does not run,
`unpair` deletes the key from its database, but nobody tells the signer then. **Taking the right away at
the signer counts too, and is what counts if the machine is lost**; what is signed in by then stays so
until its connection ends.
With a file, take `OWNER_KEY_FILE` out, delete the file and restart. Either way the gateway signs in nowhere
any more, and forgets how far it had read as you; relays that answer without a sign-in it reads on. It cannot forget the secret key for whoever has copied it.

**"Delete everything"** on the page ends the pairing, deletes the database and the keys the gateway made, and
ends the program. If Docker starts it again it is a new gateway with a new code. Your backups are yours to
delete, and so are keys in its settings and `OWNER_KEY_FILE`.

**What whoever holds the machine can read**: when you get a message and at which relay, but not from whom or
what it says (an old one, `kind:4`, shows from whom); whom you follow and mute, as far as your settings need
it; posts of the closed relays you read, as they arrive; and with the file all that you can. The relays see
your sign-in come from this address. The relays of your signer see that this gateway asks it something, and
when, but not what.

## Not yet

Words, hashtags and conversations in private mutes, `/suppress` (account-wide), VAPID rotation. Design reference: [coracle-social/nps](https://github.com/coracle-social/nps)
(MIT) was reviewed; its architecture differs (per-device channel registration rather than
NIP-WP subscriptions), so no code was copied.
