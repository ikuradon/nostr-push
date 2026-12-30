# Nostr Web Push Gateway: implementation guide

*Non-normative.* This guide accompanies [NIP-WP](NIP-WP.md). NIP-9A references are to [nostr-protocol/nips PR #2194](https://github.com/nostr-protocol/nips/pull/2194) at revision [`8034a82`](https://github.com/nostr-protocol/nips/blob/8034a82bcd6ffa9cb31cbabd06ef520ed954cc16/9a.md). The NIP fixes the wire contract; this document is SHOULD-level advice for building a gateway, running an attached relay, operating a vendor bridge and writing a client SDK. It describes how the reference implementation is meant to work. Other implementations may differ as long as they keep the NIP's observable behaviour. Where this guide uses MUST it repeats a rule whose violation breaks safety or the NIP's guarantees, not an additional wire rule.

Contents: 1 Gateway internals · 2 Relay operators · 3 Vendor bridges · 4 iOS notes · 5 Client SDK · 6 Pilot stages and deferred features.

## 1. Gateway internals

### 1.1 Event sources and the watch set

A subscription's watch set is the union of:

- `attached`: the gateway's `attached_relays`, read through the relay read grant (section 2).
- With `watches_external`: `nip65_read` (the user's `kind:10002` relays marked `read` or unmarked), `dm_relays` (`kind:10050`, DM filter only), `extra` (client-supplied, up to `max_extra_relays`) and `fallback` (`fallback_relays`).
- With `accepts_nip9a`: `nip9a` relays, which push to callbacks. The gateway opens no REQ for these on the user's behalf but the question by event id that `refetch` allows (§1.5).

Advice:

- When the watch set changes, subscribe to new relays before retiring old ones.
- Per relay, one logical REQ per filter group, for example `{"kinds":[1,6,7,16,1111,30023],"#p":["<user>"]}` and, on DM relays, `{"kinds":[1059,4],"#p":["<user>"]}`. Relays cap the subscriptions per connection, so merge logical REQs with the same kinds into fewer wire REQs and split them under the relay's limits, keeping every logical REQ's own checkpoint and coverage (§1.13).
- Never translate sender filters into `authors` for `kind:1059` or `kind:9735`: the outer author is not the sender.
- A REQ with neither `EOSE` nor `CLOSED` within about 15 s has failed; retry it. An open socket does not prove a live subscription.
- Never answer an `AUTH` challenge on an external relay. Track diagnostics per (relay, filter group): `public`, `dm`, `callback`. Mark a group `auth-required` only on a `CLOSED` with prefix `auth-required:` for its REQ, or on an `AUTH` challenge left unanswered (external) or failed, while no event of that group has arrived since. A successfully authenticated attached connection whose DM REQ reached `EOSE` with no events is `quiet`, not `auth-required`. Many relays answer an unauthenticated `kind:1059` REQ with an empty `EOSE`: that is `unverified` and must not count as coverage.
- Report relays in the user's lists that no source covers as `not-covered`.
- Extension states the reference gateway may report: `connected` (connected, no accepted REQ yet), `subscribed` (REQ sent, waiting for `EOSE`), `rejected` (REQ refused for a reason other than auth). Clients treat them as not covered.
- `readiness`: compute per group from the relay states of the enabled sources; a relay covered for one group says nothing about the other. Report `off` when all the group's categories are disabled, and never `ok` while a relay from the user's lists for that group is `not-covered` or a list it needs (for example `kind:10050` for `dm`) is missing. NIP-9A relays count only as `callback-verified`, for every enabled group; the client narrows that to the groups in the accepted `kind:30390` revision.

**Capability changes.** Store only sources the gateway offers. When an operator turns on `watches_external`, `fallback_relays` or `accepts_nip9a`, existing subscriptions keep their stored sources; start no external traffic for a subscription until its client PATCHes `relays` to opt in. When a capability is turned off, keep what is stored and report the affected sources as `unsupported`; a PATCH of `relays` made meanwhile keeps the stored NIP-9A relays it still names, adds none, and revokes those it leaves out.

### 1.2 Bootstrap of lists

The gateway needs `kind:3` (follows), `kind:10000` (public mutes), `kind:10002`, `kind:10050`, and `kind:0` if zaps are enabled. Prefer the signed events the client sends in `lists`. Verify signature and author; keep the newest per kind (`created_at`, ties by lowest id) from any source.

The NIP forbids traffic about a user outside the subscription's enabled sources, so list bootstrap stays inside that boundary:

- Lists arrive primarily as client-supplied signed events (`lists` in create or PATCH, bearer `POST /lists`). The client app obtains the user's lists (from its relay subscription, which also sees changes made in other clients, and from what it publishes) and hands them to the SDK. The SDK checks them, keeps the newest, sends those the gateway uses and lacks (newer than `Settings.lists`) after creates and edits, and reads no relays for this. When and how often the app feeds lists is the app's choice. With NDK, for example: `ndk.subscribe({ kinds: [3, 10000], authors: [pubkey] }, { closeOnEose: false }).on("event", (e) => push.updateLists([e.rawEvent()]).catch(() => {}))`.
- A gateway with `watches_external` may additionally query for the user's lists **only on relay URLs of sources the subscription has enabled**: the `nip65_read` relays (once a `kind:10002` is known), the `dm_relays`, the `extra` relays and, with `fallback` on, `fallback_relays`. Never the user's write relays or the gateway's own discovery relays unless they are such URLs. Once a day is enough there (§1.14): the client brings the newest lists itself.
- Attached relays may be read as usual. A gateway that depends on client uploads alone uses lists as old as the client's last visit: whom the user follows on another device stays silent with `follows` for days. So read them there, live: `{"kinds":[3,10000,10002,10050],"authors":[...]}` for the registered users. Advice:
  - Ask only for the kinds a subscription's settings need (`kind:3` while a category uses `follows`, `kind:10000` with `public_mute_list`, `kind:10002` and `kind:10050` for the sources that use them), and for nobody whose last subscription is gone. A follow list nobody filters by is not the operator's business.
  - Ask without authenticating: these lists are public, and what only the read grant shows must not be stored (section 2.1).
  - One question for all users. First the lists as they are, for so few users at once that the relay cuts no answer (replaceable events: at most one of each kind per user); then one question `since` a little before the last answer, which stays open. Where the users do not fit into one, let several take turns.
  - Posts come first: keep one of the relay's subscriptions for this, give it back when the relay finds the questions too many, and let no refusal touch health, `readiness` or `gap`.
  - The newest event counts, whoever brought it, an empty one too: somebody may have unfollowed everybody.
- A consented same-relay refetch of a NIP-9A callback event (`nip9a[].refetch: true`) is not a list query; nothing else is fetched for callback-only users.
- A closed personal gateway works from `lists` alone.

Report missing lists in `missing_lists`. Without a verified `kind:3`, `follows` matches nobody.

### 1.3 Classification and filtering

- Reply versus mention. The NIP leaves this to each gateway (clients verify only the kind class), so the reference gateway uses one deterministic rule and never fetches parents (fetching would add latency and extra relay queries; the NIP no longer mentions it). For a `kind:1` that tags recipient *U*:
  1. Parent reference: the `e` tag marked `reply`; else the `e` tag marked `root`; else, if only unmarked `e` tags exist (positional), the last one; no `e` tag means `mention`.
  2. If the parent `e` tag has an author hint (its pubkey element), *U* gets `reply` iff the hint is *U*.
  3. Without a hint, *U* gets `reply` iff *U* is the event's only `p` tag; otherwise `mention`.
  For `kind:1111` (NIP-22) the parent reference is the lowercase `e` (or `a`) tag and its pubkey element is the hint; steps 2 and 3 apply to lowercase `p` tags. Uppercase `P` (root author) alone makes no candidate. `kind:30023` is always `mention`.

  Multi-recipient fixture (author *X*, tags *A*, *B*):

  | Event tags | *A* | *B* |
  | --- | --- | --- |
  | `["e",r,"","root"]`, `["e",q,"","reply","<A>"]`, `["p",A]`, `["p",B]` | `reply` | `mention` |
  | `["e",r,"","root","<B>"]`, `["p",A]`, `["p",B]` | `mention` | `reply` |
  | `["e",q,"","reply"]` (no hint), `["p",A]`, `["p",B]` | `mention` | `mention` |
  | `["e",r]`, `["e",q]` (positional, no hint), `["p",A]` | `reply` | — |
  | no `e` tag, `["p",A]`, `["p",B]` | `mention` | `mention` |
  | `kind:1111` with `["e",q,"","<B>"]`, `["p",B]`, `["p",A]` | `mention` | `reply` |

  Ship this table as a shared fixture with the SDK and the gateway; add NIP-22 shapes as they come up.
- Never notify the user's own events.
- A dislike (`kind:7` with the content `-`, NIP-25) is no `reaction` and no other category: never notify it. An empty content or `+` is a like, anything else an emoji; all of them are a `reaction`.
- Legacy `from: none`. Earlier drafts had a sender filter value `none` meaning "category off". Do not advertise it, but keep accepting it from older clients (in create and PATCH, as one value or per category) and store what it meant: each public category it names leaves `categories` and its entry leaves `from` (a single `none` becomes `all`; a `none` for `dm` is dropped and `dm` stays). The Settings response then shows the category off. This helps only clients that send `none` without checking metadata: a client that sends only advertised values stops sending it, so ship client updates before or with the gateway change. Rewrite rows stored before the change the same way, without bumping `generation` (nothing the gateway does changes). Until then, treat a stored `none` as letting nothing through for the public categories it names; `dm` is delivered as its presence in `categories` says.
- Mutes. Apply public `kind:10000` tags only for the mute types advertised in `preferences.mutes`, so clients can explain what is effective. For every type but `pubkeys` only public events count: never the closed text of a `kind:4`.
  - `words` (`word` tags): NFKC plus case folding on both sides, then a substring match anywhere in the content, because many languages have no spaces between words. Search the text as it is read (section 1.6: line breaks are spaces), without its `nostr:` references: a muted `sex` must not hit the letters of an `nprofile`, nor a muted `event` every post that names another. The content of a repost is another post's JSON: do not search it.
  - `hashtags` (`t` tags): the event's `t` tags, case-folded. A hashtag that stands only in the text is a word.
  - `threads` (`e` tags): the event's own id, the root and the post answered (NIP-10 markers, or the first and the last `e` tag where there are none; NIP-22 `E` and `e`), and for a repost or a reaction the posts it names. An event a post only mentions does not count.
  - Bounds, because sender and muter can be the same person with bad intentions: at most `max_mute_entries` words, hashtags and threads in all, the registration's own first; words and hashtags of at most 100 characters, and at most 200 UTF-16 units once folded, because folding can make 18 characters of one (refuse longer ones with `400 bad_request`, pass over those of a list); at most 64 Ki units of folded words, and as many of hashtags (`400 too_many`, of a list the first); the first 16 Ki characters of a text. The same person can also register many times over, and one post names them all: fold and index the text once for each post, not for each subscription, so that a word costs a lookup and not a pass, and let other work run between subscriptions.
- Private mutes: people (`p` tags) only; words, hashtags and threads in the payload have no effect. Decrypt in memory, never log or echo them.
- Zap validation (deferred): the `description` holds a valid `kind:9734` whose `p` matches the user and the receipt, `e`/`a` match if present; the receipt author equals the `nostrPubkey` of the recipient's LNURL pay endpoint (from `kind:0` `lud16`/`lud06`, fetched under the endpoint rules and cached); the `bolt11` description hash equals SHA-256 of `description` and the amount matches. Any failure or unreachable endpoint: drop and count.

### 1.4 Freshness, deduplication and catch-up

`kind:1059` wraps carry a `created_at` randomised up to two days into the past (NIP-59), so freshness is judged by gateway clock, not `created_at`. Let *M* be the clock margin (1 hour) and *R* the seen-id retention, *R* > 2 days + 2*M* (at least 3 days), at most 7 days.

1. **Baseline.** On the first REQ for a (subscription, relay), use `since` = now − 2 days − *M* for wraps and now for other kinds; mark everything before `EOSE` as seen without notifying. Clients sync their inbox on first start instead.
2. **Seen set.** Per subscription, across all relays and callbacks. Record **every evaluated id**, including events that were filtered, muted or dropped, not only notified ones; otherwise an event muted two days ago notifies after an unmute and a restart.
3. **Checkpoint.** Per (relay, filter group), the gateway clock time up to which every result is committed. Never derived from an event's `created_at`.
   - During a replay (initial or after reconnect), **freeze the starting checkpoint**. Commit each event's seen id and queued push durably as it arrives, and advance the checkpoint only after all preceding results and the `EOSE` have committed. A crash midway through historical results then replays from the frozen point instead of skipping the remainder.
   - Live events advance the checkpoint only after their own commit.
   - Quiet but healthy connections: send a periodic liveness probe (a REQ with `limit: 0` answered by `EOSE`) and advance the checkpoint to the probe's send time. Without it a quiet user's checkpoint ages for days and every restart reports a false `gap`.
4. **Catch-up.** After reconnect or restart, `since` = checkpoint − *M* (wraps: checkpoint − 2 days − *M*), clamped to no earlier than now − *R* + *M*. If clamping cuts the window or the relay's retention is shorter, report a `gap` and do not try to fill it.
5. **Stale and future events.** Let *T* be the relay checkpoint for events received during catch-up and first-seen time otherwise. Do not notify a wrap older than *T* − 2 days − *M*; any other event older than *T* − *M* or older than the subscription; any event more than *M* after first-seen. Drops after a disconnection are reported as `gap`. Do not notify an event past its `expiration` (NIP-40) either; that is no `gap`.
6. **Atomic commit.** Seen id, checkpoint (per rule 3) and enqueue are one durable transaction per event and subscription. After a restart, resume committed pushes; never re-derive them.
7. **NIP-9A callbacks** have no checkpoint, so freshness is first-seen: a non-wrap event delivered more than *M* late is dropped (count it). After any gateway outage longer than *M*, report a `gap` covering the downtime for every NIP-9A relay, because relays' retries will arrive stale. Time in which the operator had callbacks turned off is such an outage.
8. **Persist** subscriptions, token hashes, endpoint revisions, checkpoints, seen ids (for at least *R*) and the push queue.

A crash after a push service accepted a push but before the gateway recorded it can deliver twice; clients tag notifications by event id.

**Restoring an older copy** (non-normative). Back up all of the state above as one consistent snapshot. After restoring a copy taken at time *B*, the gateway replays from the restored checkpoints (from about *B* − *M*, wraps *B* − 2 days − *M*, clamped to *R*), and events it first notified after *B* notify again, because their seen ids are not in the copy (events notified before *B* are in it and do not repeat). Pushes queued at *B* that have not reached their deadline are sent again; an expiring push may repeat. Subscriptions created after *B* are unknown: their clients get `404` and re-create them in the foreground (the NIP's rule). Leases renewed after *B* revert, and one that has lapsed in the copy is deleted at once (`404` as well). Subscriptions deleted after *B* come back until the push service reports their endpoint gone or they expire. Settings changed after *B* revert: a PATCH then meets `409 generation` and the client re-reads; a token rotated or re-issued after *B* gets `401 invalid_token`, which only a re-create in the foreground fixes.

### 1.5 NIP-9A ingest

- Callback URL: one per subscription per relay, at least 128 bits of entropy; it alone identifies both. Form: `https://<gateway>/<path with the secret>`, no query, no fragment (`isCallbackUrl`, which also refuses userinfo as local policy). Whoever knows it can post to the user's phone in the relay's name, so a copy of the database must not give it away, and yet Settings must show it later: look it up by a hash, and derive the secret from the gateway's key and a random number of the row instead of storing it.
- Order of a request: the address first (one read by its hash), so that a stranger costs a lookup and nothing else, then the size, then the rate, then the JSON. An unknown address answers `404` whatever else is wrong with the request, after the same lookup as a known one, and counts toward the limit per client (§1.9). A known one does not: a relay calls for all its users from one address on the network.
- Challenge: answer `GET ?challenge=` with `200` and the percent-decoded value exactly (RFC 3986 decoding: `+` stays `+`; no trailing newline), `text/plain; charset=utf-8`, `X-Content-Type-Options: nosniff`. Read `challenge` from anywhere in the query; the first one wins. Mark the relay `callback-verified`. Set no limit to the number of challenges: relays ask again after a restart.
- Challenge size is **local policy, not interop**: NIP-9A sets no bound, so a gateway should echo any challenge a relay can reasonably send. The reference helper `answerChallenge`, which the gateway's callback route uses from stage 2, echoes up to 4096 bytes (UTF-8, after decoding; `MAX_CHALLENGE_BYTES`) and answers `400` above that, to an absent or empty challenge, or to malformed percent-encoding. A refusal fails verification, so the relay rejects the subscription. Relays commonly send 16–32 random bytes as base64url or hex. `supports9a`, `answerChallenge`, `isCallbackUrl` and the vectors are in `@nostr-push/protocol` and its `fixtures`: `nip11Vectors`, `callbackVectors` and `challengeVectors` are portable interop vectors; `localChallengeVectors` encode this gateway's own policy (the bound, the answer to an empty challenge) and are not interop requirements.
- `POST`: the NIP fixes what `200` acknowledges (accepted, no retry) and what `404` means (retired). The reference gateway answers `200` only after the body is durably stored, processes it asynchronously and deletes the stored body once processed. What a restart finds stored is processed first. Keep the order for each callback and work on the callbacks side by side: neither a slow relay nor one flooded address may hold up the others. Stored bodies are events, private ones among them: keep none for an hour, and delete those of a relay or subscription together with its callback. A write-ahead log beside the database keeps what was deleted until it is emptied: empty it as well. A `gone` subscription answers `200` without storing. For one that is not activated (again) yet, a new endpoint for example, the body is stored like any other and judged once it is: the relay does not send it a second time. After every wait look again whether the callback is still there, and drop an event whose relay the user has taken away meanwhile. Unknown or revoked callbacks answer `404`, always; the others answer `503` while the gateway does not accept callbacks. A body that cannot be stored (full disk, busy database, too many waiting) gets `503`, never `200`. Limit what may wait for each subscription (1 MiB in the reference gateway), not what waits in all: anybody may register, name relays that never answer and use up a common room, and then nobody's events are taken. Of a body without its event keep the id alone. Limits per callback URL: 256 KiB for a body (`413`), 60 a minute with a burst of 120 (`429` with `Retry-After`). Drop and count a body whose `relay` does not normalise to the callback's relay, and answer it with `200`: a retry would change nothing. The same goes for an event that comes twice.
- One question by id: with `refetch: true` for that relay, or if it is an attached one, ask it once, anonymously, for the id of the event it called with. An answer shows that the public may read the event (§1.6: `from` and `preview`) and brings one the callback left out. Never AUTH; a relay that wants a sign-in has answered "not public". Wait at most 3 s and for nothing else: without an answer send the push without name and text. `watches_external` is not needed for it. Ask only about what will be told: not about a direct message, a NIP-70 event, or what the user's settings drop.
- Connections for these questions: one for each relay, closed 30 s after the last question, 20 at once. One post can name hundreds of users, and the relay calls for each: ask once and share the answer. A relay that gave none is left alone for 30 s, so that one that is down costs a push a wait now and then and not every time. The user names these relays: `wss:` and public addresses only (§1.9), also where the operator lets an attached relay be private, and hang up on one that sends far more than an event.
- Missing `event` without that consent, or not found: do not notify; report `callback-degraded`. If the relay gave no answer, keep the stored body and ask again a minute later.
- Inline and refetched events pass identical checks: id equals the callback `id`, id is the correct hash, signature verifies, addressed to the subscription's pubkey. A failing event is dropped silently and counted as `callback-degraded`, as is a call in another relay's name. The state holds until the relay's next event that passes. An event by the user, from a relay that ignores `ignore_self`, is dropped and no fault.
- Then classification, preferences, mutes, zap validation, freshness and dedupe exactly as for watched events.
- One hop: never register the gateway's own callback elsewhere, never forward events to another gateway. A relay-operated 9A sender (run by the relay operator, reporting only that relay's events) counts as part of the relay.

### 1.6 Payload construction

- Readability is decided **per event**. A NIP-70 `-` event never gets `from`, `preview` or `amount`. On an attached relay a kind-wide setting is not enough; ask the relay's policy for this event and `anonymous`. Events from NIP-9A or the privileged connection are not anonymously readable unless an anonymous read or the policy confirms it. Unknown means omit.
- Preview: plain text of `kind:1`, `kind:1111`, `kind:30023` without `content-warning`, at most 280 code points. Omit `created_at` for `dm`. Make it one readable line, because deployed clients show it as they get it:
  - take out control characters and those that turn the direction of writing (Unicode `Bidi_Control`), keep the joiners emoji and some scripts need;
  - line breaks and runs of space become one space;
  - a `nostr:` reference (NIP-21) becomes a short name: `@npub1abc…` for a person (for an `nprofile`, the letters of the npub inside it), `note1abc…`, `nevent1abc…` or `naddr1abc…` for a post. Look no name up;
  - shorten before cutting, and cut neither inside a character as it is read (a grapheme cluster) nor inside a short name. When nothing is left, send no `preview`.
- Padding: RFC 8188 record padding (zero octets after the delimiter) to a multiple of 256 bytes within the budget (2304 at 2400).
- Size budget. `aes128gcm` adds 103 bytes to one record. Web Push guarantees 4096 bytes of body; a bridge base64-encodes it into a vendor envelope (APNs 4096 bytes of JSON, FCM 4000 bytes of data).

| Plaintext incl. padding | Encrypted | Base64 | APNs with minimal envelope (89 B) |
| --- | --- | --- | --- |
| 2900 | 3003 | 4004 | 4093: 3 bytes left |
| 2400 | 2503 | 3340 | 3429: 667 bytes left for alert text |

If the payload is still too large after the preview cap, send wake-only. Measure real envelopes in the pilot.

### 1.7 Delivery and retries

- RFC 8030 + RFC 8291 `aes128gcm` + RFC 8292 VAPID with a `mailto:` or `https:` `sub` claim, signed with the key bound to the subscription.
- Headers: `TTL` 86400 for `dm`, `reply`, `mention`, `zap`; 3600 for `repost`, `reaction`. `Urgency` `high` for `dm`, `reply`, `mention`; `normal` for `zap`; `low` otherwise. `Topic` deferred. These headers and the size reveal the category class to the push service.
- Each queued push carries its endpoint revision and a deadline = min(enqueue + TTL, subscription expiry, the event's `expiration`). On retry, send `TTL` = remaining time; stop at the deadline.
- `201`/`202`: accepted.
- `404`/`410`: only if the push's endpoint revision is still current (ignore a late `410` for a replaced endpoint), set `gone`: stop sending and watching, refuse renew, keep id, token, settings and callbacks (callbacks answer `200` and drop) until `expires_at`. `gone` does not count toward `max_subscriptions_per_pubkey` (repeated iOS reinstalls would otherwise hit `429`).
- Reviving `gone` (by `PUT /endpoint` or by a create for the same endpoint): resume with **catch-up** from the kept checkpoints (1.4 rule 4), not a silent baseline; report callbacks dropped meanwhile as a `gap`.
- `413`: retry once as wake-only (now a NIP rule).
- `429`: honour `Retry-After`, else exponential backoff with jitter, per push-service host, or per handle for a vendor bridge that signals device-level throttling (section 3).
- `400`/`401`/`403`: likely key mismatch; set `gone` after a few consecutive failures. If many subscriptions on one host fail at once, suspect your own VAPID or clock and do not mark them in bulk.
- `5xx`/timeout: back off until the deadline.

### 1.8 Storm coalescing

Coalesce before enqueueing. Past a burst limit (3 pushes in 60 s, to be tuned), count further notifications instead of sending; at the end of the cooldown send one wake-only with `count`. Count in two classes, each with its own limit, cooldown and summary: what somebody said to the user (`dm`, `reply`, `mention`, `zap`) and what they tapped (`repost`, `reaction`). Counted together, three reactions within a minute swallow the reply after them; a full second class must never hold back the first. `count` is the number of notifications held back in the summary's own class. Keep counts durable so a restart does not lose or repeat a summary. Start with one fixed cooldown; escalation (60 s, 5 min, 1 h) can follow if the pilot shows a need.

### 1.9 Endpoints, activation and abuse

- Endpoint rules (SSRF), before storing and before each connection: `https://` only, no userinfo; resolve and reject loopback, private, link-local, CGNAT, multicast, unique-local and unspecified addresses (IPv4, IPv6, IPv4-mapped); connect only to the checked address; no redirects; connect and total timeouts (5 s, 15 s). Same with `wss://` for relay URLs and `https://` for LNURL. An operator may whitelist a colocated relay on a private address; that holds for attached relays, never for one a user names.
- Known push-service hosts: Apple, FCM, Mozilla, Microsoft (`*.notify.windows.com`), plus operator-configured bridges and UnifiedPush distributors. Advertise them in `push_origins`. Restricting endpoints to these (answer `422 endpoint` otherwise) removes activation and the aggregate cap; the pilot does this.
- Activation for other hosts: `pending_activation`, one activation push per endpoint revision with a code of at least 64 bits bound to that revision, rate-limited resends on `/test`, `/activate` idempotent. Clients persist a code that arrives before the create response.
- Aggregate egress cap per destination host for unactivated traffic to unknown hosts; operator-set or scaling caps for shared hosts; per-subscription caps everywhere; limit subscriptions per endpoint host per pubkey.
- Bridges nobody listed (the NIP's feature `bridges`; off by default in the reference gateway). They are unknown hosts with a proof on top, and what somebody can do with them is bounded:
  - No request but the `GET` of the key document goes to a host before the proof held, and only to its default port, or anybody could have the gateway knock at the ports of others. Read 16 KiB at most, and do not wait for the rest.
  - Give one answer to all that is no document, `503 bridge_unavailable`: a name that leads to a private address, a refused connection, a `404`, a page of ten megabytes. Different answers would describe other people's networks, the operator's own included.
  - First looks at hosts not seen before are limited, for each client address and in all (10 and 60 a minute); a host whose document was read once is looked at again without that limit. Keep a bounded number of documents.
  - Pushes that wait for an activation are limited for each host (300 an hour) and for each endpoint (5), and an activation gives its place back. Without the second number one phone could use up the first for everybody at that bridge.
  - Pushes to all such hosts together get a part of the places for pushes on their way (8 of 32), whatever the number for each host. A stranger with a wildcard name has as many hosts as they like, each of which can take 15 seconds to answer, and would hold up the pushes of every browser.
  - The operator can refuse a host with all below it. That ends the subscriptions that are there as well: they become `gone`, and the app learns from the `422 endpoint` to its next create that it needs another gateway.
  - What holds for bridges at delivery holds here too: never `gone` on `401`/`403`, and a `429` for one handle does not stop the others. Store with the subscription that a proof held: what the operator accepts today does not tell what an older subscription is.
- Rate limits per IP and per pubkey (per callback URL for the calls of relays, §1.5); caps on relays per user and in total; `/test` once a minute; `/suppress` a small multiple of `max_suppress_ids` per minute.
- Bearer PUT within one `push_origins` wildcard entry (for example WNS) counts as same origin.
- Bridge proofs (NIP Bridges): fetch the bridge's `nostr-push-bridge.json` under the endpoint rules, cache it for at most a day. On an unknown `pubkey` look again, but at most once in five minutes for each bridge: anybody can sign a proof with a key of their own. In between answer from the copy (`422`), or, if the last look failed, `503 bridge_unavailable` with the rest of the wait. Without a copy, do not repeat a failed fetch for as long as `Retry-After` tells the client to wait. Check the proof on create and on every endpoint replacement to a proof-required origin. If the document cannot be fetched (timeout, `5xx`, unparsable), answer `503 bridge_unavailable` with `Retry-After`, never `422`: a native app treats `422` as permanent. Re-encode `vapid_public_key` and `p256dh` canonically (decode, then unpadded base64url) before hashing; reject uppercase hex, in `blind` too. A proof whose `expires_at` is more than 24 h ahead may be refused by operator policy.

### 1.10 Credentials and leases

- NIP-98: remember accepted event ids for at least 600 s. Return the gateway time in a clock-skew `401`.
- Tokens: store only a hash, compare in constant time, rotate only on request. A create for an existing endpoint issues a new token and invalidates the old one (`401 invalid_token`); answer `404` only for ids that do not exist.
- Leases: 30 days in the pilot (7 to 30 generally). Send the expiring push 24 to 48 hours before expiry, only to active subscriptions. Delete at expiry; callbacks then answer `404`.
- `max_body_bytes`: at least 512 KiB (the NIP's RECOMMENDED floor; the reference default). A client that gets `413` on create retries without `lists` and sends each list alone through bearer `POST /lists`.
- Delete: cancel queued pushes and remove token hash, callbacks and their stored bodies, seen ids and delivery history. Keep only the latest delivery time for List.

### 1.11 VAPID rotation

Avoid rotating. When needed: publish the new key, list the old one in `retiring_vapid_keys` with a `cutoff` **no earlier than the latest `expires_at` of any subscription bound to it**, refuse it for new subscriptions, clamp renewals to the cutoff, and keep signing with it until each subscription moves or expires. Destroy it only after the cutoff. Keep revision-conditional `410` handling and deadline-bounded `429` retries during the move.

### 1.12 Logging

No event content, previews, payloads, decrypted private mutes, tokens, callback URLs or full endpoints. Pubkeys as salted hashes. The secret of a callback stands in the path of its requests: cut paths before it in every log of requests, that of a reverse proxy in front of the gateway included. Neither a client's network address nor a relay together with somebody who uses it; relays that users name (§1.14) not at all, few people may use one.

### 1.13 REQ batching

Non-normative; the reference gateway's approach, after the `batch()` and `chunk()` REQ operators of rx-nostr. Nothing here changes the wire protocol.

- **Logical and wire REQs.** Keep the per-subscription REQ of §1.1 as the unit of state (checkpoint, phase, coverage, diagnostics) and send it inside a wire REQ. Logical REQs with the same kinds share a filter: `#p` merged, `since` the smallest of theirs. A wire REQ carries one filter group. Put nothing in a filter but `kinds`, `#p` and `since` (the question for the users' own lists, §1.2, has `authors` in place of `#p`): mutes, words, follows and the read policy stay local, so merging users never puts one user's settings in a filter sent for another.
- **Local cutoff.** Give an event to a logical REQ only if it matches that REQ's own filter: kind, a `p` tag for its user, and `created_at` at or after its own `since`, before and after `EOSE`. A logical REQ then sees exactly what its own REQ would have returned, so an older neighbour's `since` never feeds it events below its checkpoint less the margin (which §1.4 would drop as stale and report as a `gap`).
- **Coverage.** An `EOSE` covers only the logical REQs its wire carried. A `CLOSED`, a timeout or a failed commit affects each carried logical REQ with its own backoff.
- **Limits.** Take per relay, per field: an operator override, else NIP-11 `limitation` (`max_subscriptions`, `max_filters`, `max_limit`, `default_limit`, `max_message_length`), else an operator fallback, else conservative defaults. Keep room for liveness probes, anonymous reads by id and the question for lists under `max_subscriptions`. Do not wait for NIP-11 before subscribing. Relays that refuse past an undeclared subscription limit (with `CLOSED` or, as strfry does, a `NOTICE`) can be learned from, once per burst, for the connection's lifetime.
- **Stability.** Collect changes for a short window before sending. Send new logical REQs in new wire REQs and leave open ones alone; rebuild a wire REQ only when the subscription budget is short (and the rebuild really places a waiting logical REQ), when removed or replaced entries dominate, when the relay truncated its answer, or when the limits changed. `CLOSE` retired wire REQs before sending their replacements. Use a fresh wire id for every send.
- **Moving a logical REQ** to another wire REQ creates no `gap` and no new baseline: before its `EOSE`, it keeps its state (checkpoint, phase, boundary, send time); after it, it is sent again from its own checkpoint.
- **Truncation: ask on.** A relay may cap results per filter or per REQ (`max_limit`, `default_limit`) and drop the older ones silently. This is what coming back after an outage runs into first. Count what each wire REQ returned before `EOSE`; at the cap it covers nobody yet. Leave it open for what comes now, and ask on beside it: the same filters with `until` at the oldest event each returned, five times at most. `until` is inclusive, so the events of that second come again and the seen set drops them; without that, those of the second the relay cut in the middle of would be lost. An answer below the cap ends it, and the first REQ then covers its users. So does an answer that gets no further: the relay ignores `until`, or has more events in one second than it returns.
- **Truncation: split.** If the last answer was still cut, a merged wire REQ (several users, or one user with several kinds sets) is split into smaller ones, at worst two halves; if not even two fit, or there is nothing to split, report as `gap` the part of the catch-up windows that no answer reached.
- **A cap learned late.** A cap that becomes known only later (NIP-11 answering after the replay) reports the windows as `gap` too, so keep a merged replay's counts and members until the relay information has answered, even if the wire REQ was retired meanwhile. Only logical REQs the subscription's coverage needs report a `gap`: the anonymous public REQ of a subscription whose public kinds the privileged REQ covers adds readability only.

### 1.14 Outside relays

Non-normative; how the reference gateway does `watches_external`. One instance reads well-known public relays, and within bounds each user's own ones, for many people. None of these relays knows it, so it takes as little of them as it can.

- **Rules of the NIP that carry this mode**: never answer an `AUTH` there; ask nothing about a user on a relay outside the sources that this registration turned on; a stored registration stays as it is until its client changes `relays`, also when the operator turns the mode on or adds a fallback relay for those who did not ask for `fallback`.
- **Which relays.** `nip65_read`: the relays of the user's `kind:10002` that are marked `read` or not marked, in the order of the list, up to `max_read_relays` (6). An address the gateway may not open (no `wss:`, a private address) takes none of these places. `fallback`: the operator's list. `dm_relays`: see below. What is left out stands in the diagnostics as `not-covered` with a text. An attached relay in a user's list is read as the attached relay it is.
- **One connection for each relay, for everybody**, anonymous. Open it when the first registration wants the relay, close it ten minutes after the last one went. Have a cap for all relays together (200). At the cap the fallback relays keep their places; the others wait, and the relay that most registrations want gets the next free one.
- **Catching up in turns.** After a start open at most 20 relays at once, the fallback relays first, then those that most registrations want. The next one's turn comes when one has caught up, does not answer, or took a minute.
- **From when on.** A connection to a relay needs time, and a place may need days. So keep the time a registration came to want a relay, and begin there and not with the first REQ (§1.4 rule 1): the first answer then holds what came in between, and nothing older rings. A relay that leaves the watch set loses its checkpoint with it: wanted again later, it begins anew and causes no `gap`.
- **When a list changes**, the relays it dropped are read until the new ones have caught up, a minute at most. When the client turns a source off, reading ends at once.
- **Filters that say little.** Use two sets of kinds only: `[1,6,7,16,1111,30023]` for whoever has `repost` or `reaction` on, `[1,1111,30023]` for the others, and sort the rest here. So filters fill up, and a relay cannot read anybody's settings from them. A change of settings that leaves the set as it is sends nothing.
- **When a relay is full** (100 people in a filter, 10 filters in a REQ, and as many REQs as its limit leaves), later ones wait as `not-covered` with a text, and get in when there is room. Whoever is watched keeps their place: after a reconnect they come first, and while a refused REQ waits for its next try, nobody gets its room.
- **Whoever left** may stand in an open REQ with others for a while. Send such a REQ anew without them within the hour; what comes for them until then is dropped.
- **Once only.** The seen set is the registration's, whatever relay, connection or callback brings an event. A signature costs a millisecond or two and an event comes from six relays, so check it once: remember the ids whose signature held, and for a copy compare only that its content makes the same id. Never remember an id before that. Otherwise a relay that is quicker sends a forged event with the id of a real one, and the real one is taken for a copy.
- **`from` and `preview`**: what an outside relay shows was read without a sign-in, so it is public.
- **Lists**: `kind:3`, `kind:10000` and the relay lists as far as the settings need them (§1.2), once a day, on the relays the registration enabled, for many people in one question by `authors`, with `since` just after the list held. An open question for changes, as on an attached relay, would cost every relay one more subscription, and bring the same list six times.
- **Messages** (`dm_relays`) are a choice of their own, off by default. Most relays serve gift wraps only to their recipient after a sign-in, and answer everybody else with nothing or not at all; a gateway that offers `dm` on such relays promises what it cannot keep. If on: only the relays of the user's `kind:10050`, `unverified` until a closed message really came, `auth-required` where the relay asks for a sign-in, never covered by silence. While it is off and no attached relay or callback can bring messages, `dm` is not advertised.
- **Readiness.** A registration with outside relays is `ok` only with the lists they need: `kind:10002` for `nip65_read`, `kind:10050` for `dm_relays`, `kind:3` where a category uses `follows`. A missing `kind:10000` does not count: many people never made one.
- **Checkpoints.** Many people times six relays is a lot to write each minute. A probe there needs to move the checkpoints on (§1.4 rule 3) only every ten minutes, since a catch-up goes back by *M* anyway; write those of one relay in one transaction.
- **Health.** An outside relay never makes the gateway unhealthy: a restart would not bring it back.

Manners. These relays were not asked by the gateway's operator, only by their own users, so:

- **Say who asks.** Every WebSocket and NIP-11 request carries `User-Agent: <program>/<version> (+<origin>; <contact>)`. The page at the origin says what the gateway does, for whom, and how an operator can have their relay left out. Do not start this mode without a contact.
- **Read NIP-11 before the first question.** `limitation.auth_required` or `payment_required`: open no connection, report `auth-required`, look again a day later.
- **A refusal is heeded.** These are refusals: HTTP `403`, `429`, or any answer with `Retry-After`; the close codes `1008` and `1013`; `CLOSED` or `NOTICE` with `blocked`, `rate-limited` or `restricted` (but `auth-required:` is a refusal of its own, and "too many subscriptions" is a limit to plan with). Wait 30 seconds, twice as long each time, up to an hour, and as long as `Retry-After` says, up to a day; add up to a quarter by chance, never subtract. After ten refusals in a row ask once a day. A row ends once the relay has answered without a refusal for as long as the last wait was. While waiting ask nothing new. What the relay answers already may stay open; where nothing is, hang up.
- **A relay that is away** is tried again after a second, then after twice as long each time, up to an hour, so it is never asked again later than after as long as it was away. After three days of silence once a day, and it is `not-covered` for its users.
- **Left out**: relays whose operators do not want to be watched, by address or by host with all below it. Never asked, whoever names them.
- **No more than five connections to one host or one network address**, whatever names lead there.

What strangers can do with it is bounded, because a key costs them nothing:

- **Registering**: 10 new registrations an hour for each client address (IPv6 by /64), and a bound for each push origin; a cap for all of them together (`503`, with `Retry-After`).
- **Knocking at others' doors.** A relay address that a user names is `wss:` on a public address, checked again at each connection. At most 20 names an hour that never answered before, for all users together, the most wanted first; one that three times does not answer like a relay is left alone for a day.
- **Floods.** Each relay may bring 50 events and 1 MB a second, and 256 KiB in one event. What answers an open question and verifies counts by its size only, or an outage could not be caught up with. What nobody asked for is dropped before its signature is looked at. Over the bound stop reading, which holds the relay back and loses nothing; a relay that stays over it for a minute is left, as after a refusal. Give the other sockets a turn after each message: what one read brings can hold thousands of posts to check, and everybody else would wait for seconds.

## 2. Relay operators

### 2.1 Read grant

The NIP states the grant abstractly. Constraints for the attached relay:

- Honour the privileged read only on an operator-designated internal listener or network, never on the public listener. If the relay has one listener (stock strfry), check the source address.
- Deployment note (non-normative): the gateway then dials the relay on the internal network but still authenticates as a client of its public URL, since the relay checks the NIP-42 `relay` tag against its service URL. Keep the two apart in the gateway: the public URL is the relay's identity (AUTH tag, `attached_relays`, checkpoints, logs), the internal one only the socket target, configured by the operator and exempt from the private-address rule of section 1.9. The reference gateway's `RELAY_DIAL_URLS` does this.
- Revocable by configuration reload.
- Count and audit every privileged REQ, without event content.
- Ordinary clients keep their restrictions. NIP-70 `-` events need no extra grant (a write-side rule).
- The gateway stores nothing it learned only through the grant except what it needs to queue the push (id, recipient, kind, category, relay hint, `created_at`), unless the relay says the public may read the event. No content, no sender pubkeys. Gift wraps stay opaque.

**Read policy hook.** `may_read(recipient | anonymous, event) → allow | deny`, reproducing the relay's per-event policy. Missing, erroring, slow or non-`allow` answers mean deny. The reference gateway ships a default hook ("recipient is in a `p` tag", `deny` for anonymous) that the operator must enable explicitly. A JSON-over-stdin/stdout plugin is enough for the pilot. With the default hook previews come only from the unauthenticated connection, which the gateway keeps open for public kinds.

**Without the grant.** An attached gateway that has no read grant, or whose read policy denies everything, can never deliver a DM. It should not advertise `dm` in `preferences.categories` (a request for it then gets `400 preference`), send no DM REQ, drop DM pushes still queued from before, and keep no authenticated connection it does not need, so that a failing `AUTH` cannot make it unhealthy. An authenticated connection for mixed-ACL kinds (below) is the one exception: it carries only those public kinds, and its health counts. A `dm` preference stored before the grant went away is not covered by any relay: report `not-covered` and `readiness.dm: "none"` rather than `quiet`, which only an authenticated connection with the grant may claim. The reference gateway's `DM_NOTIFICATIONS` does this.

**Mixed-ACL kinds.** A public kind can still contain recipient-only events. Subscribe to such kinds on the privileged connection too, apply the per-recipient policy to each event, and deduplicate after authorisation. Test: two recipients with different access, ordinary public access unchanged, and grant revocation on the internal listener.

**strfry.** Stock strfry limits AUTH-gated reads to events involving the authenticated key, and its plugin interface governs writes, so it cannot provide the grant; a patch is needed. Reference approach: a configured list of privileged reader pubkeys that bypass the restricted-read check after NIP-42 AUTH. A sidecar that reads the relay database directly works but duplicates the relay's authorisation logic.

**Disclosure and consent.** The grant relaxes the expectation that DMs are visible only to participants (wraps stay opaque, but metadata does not). The NIP requires the relay to disclose the grant in its terms and its NIP-11 `description`, with `push_gateway` plus the gateway's `attached_relays` back-link as the machine-readable form. It also requires the `dm` opt-in to say the gateway receives the wraps and learns recipient and timing metadata; relay terms alone are weak for DM metadata. The grant itself is a private interface between the relay and its own gateway; nothing outside them depends on its shape.

### 2.2 Advertising

Add `push_gateway` to NIP-11 and, if NIP-9A is supported, the string `"9a"` to `supported_nips` (NIP-9A's own requirement; there is no other signal). Typed NIP-11 decoders must accept that string entry among the integers; a strict decoder that expects only integers may reject the whole document, so check the clients you care about.

## 3. Vendor bridges

Native apps cannot receive Web Push. A blind bridge accepts RFC 8030 requests and forwards the still-encrypted body to APNs or FCM. It belongs to whoever publishes the app, because only they have the vendor's keys, and it serves that one app and every gateway. `packages/bridge` is the reference bridge for APNs.

- The app creates the RFC 8291 key pair and auth secret on the device (iOS: Keychain group shared with the Notification Service Extension) and obtains an opaque **handle** from the bridge, which maps to the device token. Endpoint forms: `https://bridge.example.com/v1/apns/<production|sandbox>/<handle>`, `https://bridge.example.com/v1/fcm/<handle>`. When the vendor token changes, update the mapping and keep the handle. The app tells the bridge its token at each start, as Apple advises: an unchanged one costs no push, and the answer says whether the handle is still there.
- Handles are per gateway and bound at issuance to that gateway's VAPID public key (the NIP now makes this, the `401` before forwarding and the `410` for revoked handles normative). The bridge requires `Content-Encoding: aes128gcm`, verifies the VAPID JWT and its `k` against the bound key before any vendor call, and cannot decrypt. Without this, an unrelated sender who learns a handle triggers the generic APNs fallback alert.
- **What protects a bridge.** Not a password in the app: every copy carries it, so everybody has it. A handle counts only after the phone has shown that it is reached: the bridge sends a background push with a one-time code to the device token (at least 128 random bits, ten minutes, five tries), and the app sends the code back. Until then nothing is forwarded and no proof is signed. Limits keep strangers from making the bridge knock at phones, or at the vendor with invented tokens, for which APNs closes connections: issuances for each client address (IPv6 by its `/64`), codes for each device token (Apple advises no more than two or three background pushes an hour), confirmed handles for each device token, and codes a minute for the whole bridge; beyond them `429` with `Retry-After`. Count for the phone only what the vendor took: an app that asks again as it was told while the vendor is away would otherwise find itself shut out for an hour once it is back. An attestation of the app (App Attest) can be asked for at issuance on top.
- **What a stranger learns: nothing.** A handle that was never issued, one that is not confirmed and one bound to another gateway key get the same `401`. That codes were sent to a device token on somebody else's request is not told either: the request is answered as usual, and no push goes out. How many handles a device token has is told only to a caller who brought back a code from it.
- **What a bridge keeps, and for how long.** Handle (hashed), device token, gateway key and times; never a body. The device token has to be readable to be used, so the table is worth protecting. An unconfirmed handle goes after an hour. A revoked one, one whose phone the vendor calls gone, and one that was not used for 90 days (no push, no word from the app) lose their device token at once, answer `410` for 30 days, the usual length of a lease, so that each gateway learns it, and then go. A write-ahead log beside the database keeps what was removed until it is emptied: empty it as well.
- **Vendor keys.** Apple's newer keys work for the sandbox or for production, not for both: hold one for each environment, and refuse a handle for an environment without a key when the app asks for it, not when the first push comes. One provider token serves all pushes under a key, renewed after 20 to 60 minutes. Codes to phones and pushes from gateways go over separate connections, so that what strangers make APNs refuse never ends the connection of the pushes.
- **Ownership proof.** VAPID authenticates the gateway, not the device owner: on an open gateway anyone who learns a handle can register it and cause real, generic alerts on someone else's phone. The NIP therefore defines `bridge_proof` for origins marked `"proof": true`. Issuance: the app shows that it receives what is sent to the device token (above; a bridge may ask for more, for example App Attest or a vendor account), sends the gateway's VAPID key, its `p256dh`, and the hash of a fresh `blind` and the recipient pubkey (version 2) or the pubkey itself (version 1, for a gateway that does not advertise `blinded_proof`); the bridge returns the endpoint and a proof with a short `expires_at` (minutes, at most 24 h). The app passes both to create or `PUT /endpoint`, and adds `blind` in version 2. Publish signing keys at `/.well-known/nostr-push-bridge.json` with `Access-Control-Allow-Origin: *`; during key rotation list old and new keys, a new one at least five minutes before the first proof signed with it (a gateway may answer from a copy of that age).
- **What a bridge still learns with version 2**: the phone, the gateway's key, when pushes come and how long they are, and how many proofs a phone asks for, which is about the number of its accounts. Version 2 hides the person, not the gateway: where a gateway serves one person only, its key is as good as a name.
- **Both in one hand.** The gateway knows person and handle, the bridge handle and phone. Whoever has both tables joins them by the handle, and no protocol prevents it. Give each its own process, database, keys, backups and logs, on machines or at least accounts of their own, and tell the users. Logs join as well as tables do: at a registration the phone talks to both within seconds, so an access log over both shows one address at the bridge and at the gateway, and even without addresses the times fit together. Turn access logs off at both, and keep what is left for days, not months.
- **Proof test vectors.** Computed with a pure-Python BIP-340 implementation that reproduces BIP-340 test vector 0, and reproduced by `packages/protocol` with `@noble/curves`. All keys are throwaway test values (secp256k1 secret keys `1` for the bridge and `2` for the recipient; P-256 points `G` and `2G`); never use them elsewhere.

  | Field | Value |
  | --- | --- |
  | bridge `pubkey` | `79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798` |
  | recipient pubkey | `c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5` |
  | `endpoint` | `https://bridge.example.org/v1/apns/production/h-test-0001` |
  | `vapid_public_key` | `BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU` |
  | `p256dh` | `BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E` |
  | `expires_at` | `1764806400` |
  | SHA-256 of the serialised array | `958fbba0bde09d8755925409405792409b2a3dfe1d777c5f87d27259a5de1bbc` |
  | `sig` (auxiliary randomness all zero) | `61766090dcee83df35e41e306ce937f7421bcf6bc7e34e096118adf0d6aa49793847a087d0b01ae0a950ec037c07c65ea8d8b62cec8c46cd5c8a9f9b6201912d` |

  Serialised array (UTF-8, no whitespace, one line):

  ```
  ["nostr-push-bridge-proof",1,"https://bridge.example.org/v1/apns/production/h-test-0001","BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU","c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5","BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E",1764806400]
  ```

  Version 2, for the same person, phone and gateway:

  | Field | Value |
  | --- | --- |
  | `blind` | `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` |
  | SHA-256 of `blind` and the recipient pubkey (what the bridge is given) | `5c6408b063aa317ff0b4a7823d8f49d5b2c83e2a5c9d7518cb744fbac37fe9a8` |
  | SHA-256 of the serialised array | `79296736ca40c9ce3d377fb45542f7ca8024bd8e7952ae40cf6caa4b936bdd4f` |
  | `sig` (auxiliary randomness all zero) | `332f646dabe0ccb4a2a68314e98357f15046d1c70afb3382e2f7448e7bb09194f304bdea54f2941ea00aa2791f1eff0f54bb980ec61eb054130f21824f83b159` |

  ```
  ["nostr-push-bridge-proof",2,"https://bridge.example.org/v1/apns/production/h-test-0001","BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU","5c6408b063aa317ff0b4a7823d8f49d5b2c83e2a5c9d7518cb744fbac37fe9a8","BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E",1764806400]
  ```

  Negative fixtures for the SDK and gateway: the same proof with uppercase hex, a padded base64url key (must canonicalise to the same bytes and verify), one flipped byte in `endpoint` (fails), `expires_at` in the past (fails), and version 2 with another `blind`, without it, or with uppercase hex in it (fails).
- The envelope below is the reference bridge's choice; an app and its bridge may agree on any other.
- Body: base64 (RFC 4648 §4, padded) in field `wp`.
- APNs: `apns-push-type: alert`, `apns-topic` bundle id, `apns-expiration` = now + TTL (`0` if TTL is 0), `apns-priority` 10 for `Urgency: high` else 5. Envelope `{"aps":{"alert":{"title":"Nostr","title-loc-key":"Nostr","body":"New notification","loc-key":"New notification"},"mutable-content":1},"wp":"<base64>"}`. The NSE decrypts, applies the client rules and rewrites the alert. If it does not get to run, iOS shows this alert: the publisher sets the words, and the app translates them under these keys. By default the words are their own keys, so that they show whether iOS falls back to the text or to the key when the app has no translation. The bridge adds no category, name or sender, for it knows none.
- FCM HTTP v1 data message `{"data":{"wp":"<base64>"}}`, `android.ttl` = TTL, `android.priority` `HIGH` for high urgency else `NORMAL`.
- **For whoever builds the app**, `fixtures/native` in this repository has one push of each type as APNs hands it to the extension, with the throwaway keys that open it, the documents, answers and errors of a gateway and of the reference bridge, and good and bad proofs.
- Envelope over the vendor limit: answer `413` without forwarding.
- Response mapping. A bridge keeps no queue: what the vendor did not take, the gateway repeats.

  | APNs | FCM | Bridge answers |
  | --- | --- | --- |
  | `200` | accepted | `201` |
  | `410`, `400 BadDeviceToken` | `UNREGISTERED` | `410`, but `503` if the handle has another device token meanwhile, or if the app has given this one after the `timestamp` of the `410` |
  | other `400` (for example `DeviceTokenNotForTopic`), `403`, `404`, `405` | authentication failures | `502`: the bridge is set up wrong, and the gateway must not read it as a key mismatch. After `403 ExpiredProviderToken` a new provider token is tried once, if the old one is at least 20 minutes old |
  | `413` | too large | `413` |
  | `429 TooManyRequests` | rate limit | `429`; when one device token is throttled, scope `Retry-After` to that handle, so that host-wide backoff does not stall unrelated phones |
  | `429 TooManyProviderTokenUpdates`, `400 IdleTimeout`, `5xx`, no answer, connection closed | `5xx`, no answer | `503` with `Retry-After` |
- Log no bodies, device tokens or client addresses; log handles only hashed, and count by route and reason, never by handle. A reverse proxy in front logs the handle (it stands in the path) and the phone's address: turn its access log off.

## 4. iOS notes

- Web Push works only for Home Screen web apps (16.4 and later). Order: load metadata and register the Service Worker early; on a user tap call `subscribe()` with `userVisibleOnly: true` and the gateway key; then have the signer (possibly a NIP-46 bunker in the foreground) sign the NIP-98 event for the exact create bytes, re-signing once on `401`.
- Every push must show a notification, or the system revokes the subscription. This is why all filtering happens on the gateway.
- Replacing a notification by `tag` is unreliable on iOS.
- A cold Service Worker with no window, signer or network must still show something inside `waitUntil`. Measure whether a bearer renew fits there.
- Native iOS apps use APNs through a vendor bridge; the pilot needs a test app with an NSE and a bridge handle API.

## 5. Client SDK

- **Dependencies.** No Nostr library dependency. A NIP-07-shaped signer (`getPublicKey`, `signEvent`, `nip44.encrypt`), defaulting to `window.nostr`, with thin adapters for NDK, nostr-tools and rx-nostr. A dependency-free Service Worker module for `importScripts` plus an ESM build. A drop-in script and Web Component. No global `window.nostrPush`.
- **NIP-9A, for whom.** Off until the app asks for it, and in a bundle of its own. The relays are the user's read relays whose NIP-11 advertises the string `"9a"` in `supported_nips` (`supports9a`), without the gateway's attached relays, up to `max_nip9a_relays`; those registered already come first, so that a new relay never pushes out one that works. None is the normal answer today: say so calmly, it is no error. Guess nothing: no `"9a"`, no `kind:30390`.
- **Publishing `kind:30390`.** PATCH `relays.nip9a` first, a fresh `d` for each relay, then sign one event for each and hand it to a host-supplied `publish(relay, event) → OK` hook, which sends it to that relay alone. NIP-9A requires "Relays MUST serve `kind 30390` events only to their author." (`8034a82`), but a client cannot check it, so read the relay's NIP-11 again right before each sending: a relay that has given up NIP-9A would serve the event, with the secret callback URL in it, to anybody. Check `OK`. Read the address back and compare the event id where the app can read as the user; nobody else gets an answer from such a relay, so an anonymous look proves nothing. Then ask the diagnostics for `callback-verified`. Republish with `created_at` greater than the previous version; on a collision, re-read settings and retry from current state.
- **Every one is a signature,** and the user may hold their key in a remote signer. Say how many there will be before the first, those for the gateway's own API included, go on only once the user agreed, and never ask for more than that. Start only from a tap. A refusal in the middle ends the asking: what was done stays, and the state names the relays that are missing. Keep a signed event before sending it, so that one that did not arrive goes out again without a new signature.
- **The callback URL is a secret.** It stands in the event, in Settings and in the client's own store. Keep it out of errors, logs, the state the app sees and messages between tabs. Relays quote the address they could not reach: do not show a message that contains a part of it, and do not pass on what the host's `publish` threw.
- **Tokens and renewal.** Keep tokens in IndexedDB for the Service Worker. Renew on app open and from the Service Worker when a push arrives, at most about once a day, only for the account's current subscription at its selected gateway. Never renew a retired subscription; use its token only to delete it. After a re-create, replace the stored token at once: the old one answers `401 invalid_token`.
- **Routing records.** Keep one record per subscription: gateway (`api`), subscription id, account pubkey, token, retired flag, keyed so the Service Worker can look up (gateway of the receiving endpoint, `sub`, `to`). A web origin has one endpoint, so its gateway is the selected one; a native app maps each handle to its gateway.
- **Activation before create returns.** The activation push can beat the create response. Store the code under (`sub`, `to`) and post it when create returns that id; drop it after a few minutes.
- **Lists.** Feed the user's signed lists to the SDK when the app obtains or publishes them (users also change them in other clients). The SDK sends the lists the gateway uses with bearer `POST /lists` (no signer prompt), each list alone after a `413`, and sends them again after a create or re-create (a `200` re-create ignores `lists` in its body). Use PATCH only when settings change too.
- **NIP-9A upkeep.** Re-send the latest signed `kind:30390` unchanged (no new signature) on start if the relay took it more than about a week ago. Record per relay which kinds the accepted revision holds; count a `callback-verified` relay as covering only the groups whose enabled kinds are all among them. When a PATCH changed the enabled kinds, publish a new revision to each relay in the same foreground action, and show newly enabled groups as pending on a relay until it took it. A relay that was `callback-verified` and is `callback-pending` or missing in the diagnostics has lost its address (a new gateway key, a PATCH by another client): PATCH and publish anew, with a fresh `d`, on the next tap. A gateway that has turned callbacks off leaves its relays out of the diagnostics as well, but keeps their addresses: before you believe that a missing one is lost, read the metadata again, and with `accepts_nip9a: false` change nothing. Ending publishes nothing: the gateway answers `404` and the relay deletes the event.
- **Lost create response.** Send every create with a fresh `create_id`, persisted before sending, and keep it until the response arrives. Retry the create (same endpoint, same `create_id`). On `200`, adopt the stored settings; only if the returned `create_id` is the one sent **and** `generation` is `1`, PATCH any differences automatically (on `409`, adopt the newer settings); otherwise PATCH only when the user explicitly edits.
- **Body too large.** On `413` for a create, retry without `lists`, then send each list alone with bearer `POST /lists`.
- **Private mutes.** The app decrypts its own `kind:10000` and passes the tags; the SDK sends only the `p` tags, encrypted to the gateway `pubkey` with the signer's `nip44.encrypt`, and only after the user opted in for that gateway (the operator can read them).
- **PATCH.** Omitted members are kept; send `null` to clear `label` or `private_mutes`.
- **`429` on create.** List the account's subscriptions and offer to delete stale ones.
- **DMs.** Before enabling `dm`, get explicit consent, say notifications are generic, that the gateway receives the user's gift wraps and learns who receives DMs and when, and that until account-wide suppression is available the user's own sent DMs can alert their other devices. Before publishing a DM, send only the self-addressed copy ids to `/suppress` and publish the copy only once `/suppress` has answered: after `204`, or after a failure, accepting that the copy may alert.
- **Leaving a gateway.** Say that relays may keep posting full callback events to the old gateway until its lease ends if the old registration cannot be deleted.
- **Same gateway, new VAPID key.** Unsubscribe and subscribe again in the foreground, then `PUT /endpoint` for every local account on that endpoint (bearer if same origin, else NIP-98). Never delete these subscriptions; retry failed PUTs on the next start; on `404` create and publish fresh `kind:30390` events. Compare the metadata key with the subscription's key on start.
- **Switching gateways.** (1) Fetch the new metadata and check `version`. (2) For every local account sharing the endpoint, probe access with NIP-98 `GET /subscriptions`, and compare each account's required sources and categories with the new gateway's metadata; show known losses and get confirmation **before** releasing the endpoint. (3) Obtain a new endpoint: web unsubscribes and subscribes with the new key; native obtains a new bridge handle (or distributor endpoint) and revokes the old one, retrying later. (4) Create subscriptions with the client's own copy of settings and lists, re-encrypting private mutes to the new `pubkey`. (5) Publish a new `kind:30390` per NIP-9A relay with a fresh `d`; ask for these signatures together with the losses, before the endpoint is released, and move without the relays if the user declines. (6) Attempt bearer `DELETE` at the old gateway and retry on later starts; this stops relays posting full events to the old gateway until lease expiry. Cleanup remains best-effort.
- **Unknown `sub` or mismatched `to`.** Show generically and use no token; delete only a retired subscription that matches its record exactly.
- **Payload type and tag.** Decide the type in the NIP's order (`activation`, `expiring`, `wake`, `category:"test"`, else event with `id`). Tag OS notifications with a hash of gateway origin, `sub`, `to` and event id, so two accounts on one device never replace each other's alert.
- **Sender filter in a UI.** Per enabled public category, offer `all` and `follows` where the gateway advertises them, next to the category's checkbox; unchecking the category is how a user turns it off, so offer no "nobody" choice. Never send `none` (earlier drafts' "category off"); read one an older gateway still holds as §1.3 stores it: the public categories it names are off, and `dm` stays as its presence in `categories` says (a single `none` or a `dm` entry never turns DM off).
- **Readiness.** `off` means the user disabled the group; show it differently from `none` (enabled but uncovered). A Service Worker holding only a token cannot tell these apart itself.
- **Category check.** After fetching, check only the kind class (`reply` and `mention` together); on failure show generic text and sync.
- **Tests.** One create fixture through NDK, nostr-tools, rx-nostr and a custom signer; cold worker display without network; renew only the selected registration; tap opens the account in `to`; quiet phone reopening after expiry; late push to a retired handle.

## 6. Pilot stages and deferred features

1. Attached relay with the read grant (patched strfry), web SDK, Service Worker, APNs bridge issuing `bridge_proof`, listed with `"proof": true` and enforcing VAPID-restricted handles. Endpoints restricted to `push_origins` (no activation, no aggregate cap). No VAPID rotation (field kept). One fixed storm cooldown.
2. NIP-9A ingest, with the one question by id that `refetch` allows, and the client `kind:30390` flow. Callback states are required from this stage.
3. FCM bridge.
4. Outside relays (`watches_external`, §1.14): `nip65_read` and `fallback`, for a gateway that serves many people or one; `dm_relays` where the operator turns it on. `extra` stays off (`max_extra_relays: 0`): a client can put a relay into the user's list instead, where every other gateway finds it too.

Not yet assigned to a stage: `extra`, and UnifiedPush (see NOTES).

Deferred, specified in the NIP's vocabulary but implemented later: `zap` and zap validation, words, hashtags and threads in private mutes (which apply `p` tags only), account-wide `POST /suppress`, `access: "paid"`, merged multi-user REQs, cross-device PATCH UI, `followers`. Dropped from the wire for now, may return: id-only alerts for unobtainable callback events, `rotate_callbacks` (use remove and re-add), a truncation ladder (the single step is the 280-code-point cap then wake-only), the `Topic` header with bridge collapse mapping, a `lagging` state with `lag_seconds`.

After the pilot the NIP and this guide go upstream together; the reference gateway is one implementation among others.
