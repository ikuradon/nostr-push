# Spec notes from the reference implementation

Points where `spec/NIP-WP.md` (wire version 1) or `spec/GUIDE.md` is ambiguous, or where the
implementation had to pick a reading. None of these invent wire behaviour; each states the
reading the code uses so it can be confirmed or corrected in the NIP.

## Protocol (`packages/protocol`)

1. **Padded base64url.** The NIP says `vapid_public_key`, `p256dh` and `auth` are unpadded
   base64url and gateways compare decoded bytes. GUIDE §3 requires a *padded* key to
   canonicalise and verify. The decoder therefore tolerates trailing `=` everywhere and all
   comparisons use decoded bytes; the encoder always emits unpadded.
2. **NIP-98 `d` tag entropy.** "At least 64 random bits" does not fix an encoding, so a
   verifier cannot measure it. The verifier requires a `d` tag of at least 11 characters
   (64 bits in unpadded base64url); the SDK sends 128 bits (22 characters).
3. **NIP-98 `payload` on bodyless requests.** The NIP requires the tag "whenever there is a
   body". For requests without a body the verifier accepts the tag absent or equal to the
   SHA-256 of the empty string.
4. **`from` map entry for `dm`.** `dm` "takes no sender filter", but the NIP does not say
   whether a `from` map containing `dm` is an error. The checker ignores such an entry
   rather than answering `400 preference`.
5. **kind:1111 `a` parent hint.** GUIDE §1.3 says the parent's "pubkey element" is the hint.
   For an `a` parent the pubkey is taken from the address coordinate (`kind:pubkey:d`).
6. **GUIDE §3 vector.** The bridge_proof vector is now checked by a second implementation
   (`@noble/curves` BIP-340 with all-zero auxiliary randomness): the serialised array, its
   SHA-256 and the signature all match the published values.

## SDK and Service Worker (`packages/sdk`, `packages/sw`)

7. **Gateway of the receiving endpoint.** A Service Worker cannot tell which endpoint a push
   arrived on. Following GUIDE §5 ("a web origin has one endpoint, so its gateway is the
   selected one"), the worker routes by the selected gateway stored by the SDK. It never
   matches, or uses the token of, a record of another gateway: retired records left by a
   gateway switch are deleted by the page (`retryRetiredDeletes`), not from a push.
8. **"Current subscription" for `expiring`.** The worker treats every non-retired record of
   the selected gateway as the current subscription of its account.
9. **`pushsubscriptionchange` across origins.** A worker holds no signer, so an endpoint
   replacement that changes origin (`401 origin_change_requires_nip98`), a `404`, or a
   network failure is flagged on the record for the page to finish with NIP-98 in the
   foreground (re-creation is foreground-only per the NIP).
10. **Generic text for an unmatched activation push.** The NIP keeps early activation codes
    "with its `sub` and `to`"; the worker shows generic text and stores the code under
    (selected gateway, `sub`, `to`) until the create returns (dropped after 10 minutes).
    The SDK saves the record before it scans for codes, and the worker stores the code before
    it looks for the record again, so whichever runs second posts the code.
11. **Gateway switch step 5** (fresh `kind:30390` per NIP-9A relay) is done by `switchGateway`
    where the app hands it `nip9aSwitch` from `@nostr-push/sdk/nip9a`. Without it, `relays.nip9a`
    goes into the create as the app wrote it and nothing is published.

## Gateway (`packages/gateway`)

12. **`private_mutes` when not advertised.** Unless `PRIVATE_MUTES=1`, the gateway advertises
    `private_mutes: false` and answers `400 preference` to a create or PATCH that sets a
    ciphertext (PATCH `null` still clears). See 36 for the enabled behaviour. The NIP does not name
    the error for an unadvertised optional field; `preference` was chosen because the field is
    a preference.
13. **Re-create body.** A create that matches a live subscription (same pubkey and endpoint)
    returns the stored settings with a new token and only takes the new `keys` and VAPID key;
    `lists`, `preferences`, `relays` and `label` in the body are ignored, as the NIP's "stored
    settings stay" reads. A revived `gone` subscription becomes `active` again, as the
    NIP's Re-create rule says without exception, also when it went `gone` before its
    activation completed; the unused code is dropped. Only a push service `404`/`410` makes a
    subscription `gone`, so the endpoint that never proved delivery is one the push service
    already called dead; a re-create that wants activation in that case would need the NIP
    to say so.
14. **Endpoints without `push_origins`.** When the operator configures no `push_origins`, every
    endpoint that passes the endpoint rules is accepted as `pending_activation` and an
    activation push is sent. The NIP describes activation but not this default.
15. **Re-create at the limit.** A re-create is checked before the subscription limit (it
    replaces itself); an expired subscription on the same endpoint is deleted first, then
    the limit applies.
16. **Checkpoints with two connections.** The freshness checkpoint is kept per (subscription,
    relay, filter group, connection), because the privileged and anonymous REQs on one relay
    reach EOSE independently. The NIP speaks of one checkpoint per relay. NIP-42 is handled
    as rx-nostr does it: privileged REQs go out as soon as the socket opens, a challenge is
    answered whenever it comes (also again on an authenticated socket), and every privileged
    REQ is sent again after the AUTH's `OK`. The privileged REQ keeps three durable values:
    a verified checkpoint, advanced only by results of a REQ sent and committed while
    authenticated with no challenge pending; an unverified one, advanced only on a socket
    that never challenged (the NIP's `unverified` mode; it is used for catch-up only while
    the relay still has not challenged, so a relay that never challenges keeps catching up
    across restarts); and the send time of its first baseline. Nothing advances while a
    challenge is pending or failed, or after an `auth-required:` CLOSED, and a challenge
    withdraws the privileged REQs' coverage until they are re-sent. Once authenticated, a REQ
    catches up from its verified checkpoint, or, if it has none yet, from its first baseline
    less the margin: replayed events dated after that (and not before the subscription) are
    notified, earlier ones (and every gift wrap, whose date is randomised) are baseline; a DM
    replay from a baseline older than the margin reports the window since it as a `gap`,
    whatever the socket's standing and whether or not an EOSE committed before the
    challenge, and so does an authenticated DM replay of any age once unverified coverage
    was claimed since the baseline. A challenge string already answered on the socket (the
    last 16) is not answered again (khatru repeats it with every REQ it refuses), and a
    challenge clears what the DM REQ had delivered, so a failed re-challenge reports
    `auth-required`. Schema 3 moves every earlier privileged checkpoint to the unverified role
    (its socket's standing is unknown) and gives it a baseline at the subscription's
    creation, so an authenticated replay starts there (clamped to the seen retention and
    reported as a `gap`). A DM replay from a baseline less than the margin old with no
    unverified coverage claimed meanwhile (the first REQ never reached EOSE before the
    challenge) reports no `gap`, so a gift wrap withheld in that window is lost silently;
    the margin bounds what any baseline marks seen. No value is ever rolled back, so a late
    challenge, a reconnect before it, or a deletion cannot lose or restore anything; no
    checkpoint, seen id or gap is written for a subscription that no longer exists (a read
    decision that resolves after a deletion restores nothing). The cursor-lag metric uses
    the point each REQ would resume from (on a relay that has challenged, the verified
    checkpoint or else the baseline). A relay that challenges and never answers the AUTH
    leaves the privileged REQs `subscribed` (not caught up) until
    the socket reconnects. Advancement is
    decided when the commit runs: work queued for a REQ that was closed or replaced
    meanwhile does not move its checkpoint, and a privileged REQ whose EOSE did not count is
    reported `subscribed`, not `caught-up`. An optional REQ (the anonymous public REQ when
    the privileged one covers every public kind) records no `gap`. Every REQ attempt uses a fresh
    wire subscription id, so a late EOSE of an earlier attempt is never taken for the retry.
    A liveness probe answered with `CLOSED` (a gated relay's `auth-required:`) counts as a
    live answer but advances nothing.
17. **`gap`.** Reported when a catch-up window was clamped to the retention bound, or when an
    event was dropped as stale after a disconnection. The NIP defines `gap` as "the latest
    window the gateway could not cover" and makes `readiness` `ok` require `gap: null`, but
    does not say when a gap stops counting. The gateway keeps the latest gap, so readiness
    stays `degraded` after one; an expiry rule (for example clearing it after R) should be
    specified. A subscription created more than M before its first REQ (a renewal, revive or
    restart) also starts with a baseline gap, because its baseline marks events seen that
    were never evaluated.
18. **`missing_lists` in relay-attached mode.** Reported only for lists the stored
    preferences need (`kind:3` for `follows`, `kind:10000` for `public_mute_list`), whatever
    the relay set, until a client sends them or the attached relay has them (43). Per the NIP's
    parenthetical ("a subscription with no external sources needs no lists") these do not
    affect `readiness`, although `follows` filtering without `kind:3` drops every sender.
19. **`PUT /endpoint` after asynchronous checks.** The bridge-key fetch for a `bridge_proof`
    may take seconds. The gateway rechecks the request against the live row inside the
    commit transaction (bearer token or NIP-98 pubkey, expiry, same-origin rule for bearer,
    `endpoint_exists`) and answers as if the request had arrived then: `401 invalid_token`
    after a token rotation, `401 origin_change_requires_nip98` when a signed move changed
    the origin. The NIP does not describe concurrent replacements; no new error code is used.
20. **Read policy failures.** The NIP's hook answers `allow | deny`. The gateway also has an
    internal `error` (timeout, crash, plugin unavailable): it denies the event now, does not
    mark it seen and freezes the REQ's checkpoint, which is replayed after the REQ timeout,
    so the event is evaluated again. A definite `deny` is final.
21. **Relay connection policy.** Attached relays must be `wss:` and must not resolve to a
    private, loopback, link-local or reserved address (checked at connect time on the
    resolved address, redirects refused). `ALLOW_PRIVATE_RELAYS=1` is the explicit operator
    exception for development; the NIP leaves relay addressing to the operator.
22. **kind:4 and mutes.** `dm` takes no sender filter, but a pubkey mute (public mute list or
    `mutes.pubkeys`) still drops a legacy kind:4 DM, whose author is visible. Gift wraps
    (kind:1059) cannot be muted by sender because the sender is hidden.
## APNs bridge (`packages/bridge`)

23. **Unknown handle.** The NIP fixes `401`/`403` before forwarding and `410` for a revoked
    handle after authentication, but not the answer for a handle the bridge never issued. It was
    `404`, which gateways treat like `410` (`gone`), and it told every stranger which handles exist.
    See 61.
24. **Per-handle `429`.** GUIDE §3 asks bridges to "scope `Retry-After` to that handle so
    host-wide backoff does not stall unrelated phones", but RFC 8030 `429` carries no scope and
    the NIP tells gateways to back off per push host. The bridge answers `429` with
    `Retry-After` and remembers the backoff for that handle; a gateway still backs off the
    whole bridge origin. A distinct signal (for example `503` with `Retry-After` for
    per-subscription throttling) would need to be specified.
25. **VAPID failure codes.** The NIP allows `401` or `403`. RFC 8292 §4.2 has `403` for a valid JWT
    by another key; the bridge answers `401` there too, because the difference tells a stranger
    that the handle exists (61).
26. **Handle issuance API.** The NIP leaves the app ↔ bridge API private; `POST /v1/handles`, the
    device-possession challenge (`verify`) and the proof re-issue for additional accounts on one
    device are the bridge's own design.
27. **Recovery after a bridge `410`.** A token change keeps the bridge endpoint, but the
    gateway already marked the subscription `gone`. The NIP's revive paths (`PUT /endpoint`
    or a re-create) both need a fresh `bridge_proof`; nothing in the NIP lets a bridge tell
    the gateway that a handle works again, so recovery is a client action per account.

## NIP-9A alignment (PR #2194 at `8034a82`)

NIP-9A is an open draft; its text and number may still change. These are the places where
NIP-WP or the reference code goes beyond, or reads into, that revision.

28. **Discovery.** The only signal is the string `"9a"` in NIP-11 `supported_nips` (`supports9a`).
    The earlier NIP-WP field `"nip9a": true` is gone and is not read; the negative vector in
    `nip11Vectors` keeps it that way. The registration-API names `nip9a` (source name,
    `relays.nip9a[]`, `accepts_nip9a`) are NIP-WP's own wire names, unrelated to the NIP-11
    signal or to the upstream dispute over the number `9a`; they stay for wire version 1.
29. **No retry after `200`.** NIP-9A says nothing about retries. NIP-WP's "the relay MUST NOT
    retry" a `200`-acknowledged delivery, and "other statuses are temporary", are NIP-WP
    additions; a relay that follows only NIP-9A may still retry, so callback events are deduped
    by id like watched events (GUIDE §1.5).
30. **`404` and `gone`.** NIP-9A: a relay SHOULD delete the subscription on `404`. NIP-WP adds
    that `200` acknowledges deliveries for a `gone` subscription (dropped by the gateway).
31. **Challenge.** NIP-9A requires only a random `challenge` query parameter and a `2xx` whose
    body is exactly the challenge. Length, alphabet, encoding and how it is appended to a
    callback that already has a query are not fixed. NIP-WP therefore requires callback URLs
    with no query and no fragment, reserves the parameter name, and fixes RFC 3986 decoding
    (`+` is not a space). A gateway may refuse a challenge with a non-2xx, which fails
    verification. The reference bound (`MAX_CHALLENGE_BYTES` = 4096, raised from 1024) and the
    `400` for an empty challenge are local policy (`localChallengeVectors`); `callbackVectors`
    and `challengeVectors` are proposed interop vectors, not upstream ones. Relays on a revision
    before `8034a82` advertise `9a` but never fetch a challenge, so they stay `callback-pending`
    and count as not covered even while delivering.
32. **`kind:30390` confidentiality.** NIP-9A states "Relays MUST serve `kind 30390` events only to
    their author." It does not say how a relay authenticates the author (NIP-42 is the obvious
    reading), and the rule was challenged in upstream review. Clients cannot test a relay's
    conformance, so NIP-WP keeps its client-side restriction (publish only to relays advertising
    `"9a"`, one relay per event) and treats the callback URL as a secret.
33. **Relay URL in callbacks.** NIP-9A defines no normalisation for the payload `relay` field.
    The gateway (callback ingest, stage 2) compares it with the callback's relay after
    normalising both (NIP-WP "Relay URLs"); relays are not required to send that exact form.
34. **Fields not relied on.** NIP-WP makes `include_event` a SHOULD (a MUST only for DM or
    AUTH-gated filters); the reference client will always send it once it publishes
    `kind:30390` (stage 2), and a missing `event` falls back to refetch or `callback-degraded`.
    NIP-9A has no expiry and asks clients to re-sync periodically (relays may also drop
    subscriptions at their discretion); the planned weekly re-send is a reference default, not
    a rule.

## REQ batching (`packages/gateway`)

35. **Merged REQs.** GUIDE §1.1 described one REQ per filter group per user; the gateway now
    merges those logical REQs into fewer wire REQs and splits them under the relay's limits
    (GUIDE §1.13, after rx-nostr's `batch()`/`chunk()`). Nothing on the wire changes for
    clients, and no NIP text depends on the REQ layout, but some readings had to be picked:
    filters carry only `kinds`, `#p` and `since`; logical REQs that differ in `since` share a
    filter with the smallest one, and each gets only events at or after its own `since` (the
    local cutoff), so checkpoints, `gap` and diagnostics stay per subscription. Limits come
    from NIP-11 `limitation` with operator override and fallback (`RELAY_LIMITS`); the
    truncation cap is the smaller of `max_limit` and `default_limit`, because the gateway
    sends filters without `limit`. A subscription limit the relay does not declare is learned
    from refusals whose text names it (`CLOSED`, or strfry's `NOTICE` without a subscription
    id), so a relay that gives no such text is only handled by operator settings. A relay
    that truncates a merged answer at its cap is detected by counting results before `EOSE`;
    if not even a split in two halves fits the subscription budget the catch-up windows are
    reported as `gap`, and a cap learned after coverage was committed (or while its commit is
    still queued, or after the merged REQ was retired while NIP-11 was still outstanding)
    reports them the same way; only REQs the subscription's coverage needs report it (as for
    every other `gap`, not the optional anonymous public REQ). While
    a relay's AUTH is failed or unanswered, merged privileged REQs whose `EOSE` did not count
    are not rebuilt, so a new subscription may wait for room until the AUTH `OK` or a
    reconnect.
36. **Private mutes.** The NIP says only "a NIP-44 payload to the gateway `pubkey`". Readings
    the gateway picks: the sender is the subscriber (the conversation key is the gateway key
    with the subscription's pubkey; NIP-44 carries no sender, so no other reading works without
    a wire change); the payload is checked when it is set (v2 only, at most 87,472 characters, a
    JSON array of string arrays), else `400 bad_request` with a fixed message; more `p` tags
    with a valid pubkey than `max_mute_entries` (repeats counted) is `400 too_many`; `p` tags
    apply, other tags (and invalid `p`) are ignored, also when `preferences.mutes` lists more than
    `pubkeys` (42). Private
    mutes apply whether or not `public_mute_list` is set. A re-create ignores the field like the
    other settings (13): only whether the gateway offers private mutes is checked there (`400
    preference`), not the payload. When the gateway key changes, stored payloads no longer
    decrypt and are cleared at startup (`has_private_mutes` turns `false`); turning the feature
    off keeps them unapplied, and an operator command deletes them. The gateway refuses to start
    with private mutes unless `/metrics` needs a token (`METRICS_TOKEN`): its counters move with
    each delivery decision, so on a quiet gateway a public endpoint could show that one event
    was muted.

## Sender filter (`packages/protocol`, `packages/gateway`)

37. **Legacy `from: none`.** The NIP no longer has `none` (it meant "category off", the same as
    leaving the category out of `categories`); a gateway MAY translate a sender filter from an
    earlier draft before the `400 preference` check. For older clients the checker accepts
    `none` without advertising it (`checkPreferences`), and the gateway stores what it meant
    (`dropLegacyOff`: the category leaves `categories`, the entry leaves `from`), so the
    Settings response already shows the category off. Schema 4 rewrites stored rows the same way
    and keeps `generation`. This helps only clients that send `none` without checking metadata;
    an earlier managed SDK stops sending it once it is not advertised. A transition reading, not
    a wire value: clients never send it, and a gateway may drop it once no client does.

## What notifies, and how it reads (`packages/gateway`, `packages/protocol`)

38. **Two summaries in one minute.** The NIP allows one wake-only push "with `count` for a
    coalesced burst" and does not say what a burst is. The gateway counts what somebody said
    (`dm`, `reply`, `mention`, later `zap`) and what they tapped (`repost`, `reaction`) apart
    (GUIDE §1.8), so two wakes can follow each other closely, each with the count of its own
    class. The payload does not name the class: a client cannot add the two up, and a web client
    that derives its tag as the NIP says (the push type in place of `id`) shows the later one in
    place of the earlier, as it did for two bursts in a row. Schema 5 keeps the counters by
    class; a counter written before is kept as one of taps, so its summary still comes with its
    count.
39. **Expired events (NIP-40).** The NIP does not mention `expiration`. The gateway sends no push
    for an event from the second its first `expiration` tag names, whether it comes late or waits
    in the queue, and the push's `TTL` ends there too, so a push service does not deliver it to a
    phone that was off. A value that is not a decimal number is ignored. For a gift wrap the tag
    is the wrap's own. A shorter `TTL` tells the push service that the event expires, not what it
    is. A summary's `count` still includes an event that expired while it was held back.
40. **Dislikes.** The NIP's table calls every `kind:7` whose last `p` tag is the user a
    `reaction`. The shared classifier leaves out the one whose content is exactly `-`, which
    NIP-25 says is a dislike (GUIDE §1.3): nobody asked to be woken for it, and the payload could
    not say that it is one. Other gateways may still push it, so `kindMatchesCategory` keeps
    accepting any `kind:7`. An emoji such as a thumb down is a reaction like any other.
41. **What a `preview` holds.** The NIP says "plain text, at most 280 code points". The gateway
    reads that as text for one line of an OS notification, not as the post's own bytes (GUIDE
    §1.6): a client must not compare it with the event, which it fetches by `id` anyway. All
    twelve `Bidi_Control` characters go, the harmless marks too, so a mixed line can set a
    punctuation mark on the other side; the text itself keeps its direction. References are
    recognised by form, without their checksum, and only with the `nostr:` prefix; a post that
    names a bare `npub` keeps it. Nothing shows that a preview was cut, as before. The worker
    makes the same line of what it gets, for gateways that send the raw text.
42. **Muted words, hashtags and conversations.** The NIP's vocabulary had `words` and `threads`;
    `hashtags` is new, because `kind:10000` has `t` tags and no name covered them. The gateway
    lists all four in `preferences.mutes`. A client that knows only `pubkeys` loses nothing: the
    SDK asks whether a type it has is listed, and whether any is. Existing registrations with
    `public_mute_list` get the effect at once, as the user's public list says. Readings (GUIDE
    §1.3): a word matches anywhere in the text, NFKC and without regard to case (upper then lower
    case, so `ß` is `ss`), in the text as a preview shows it but whole and without its references,
    whose short names (`note1abc…`) the sender did not write. A word or hashtag that is empty,
    longer than 100 characters or longer than 200 UTF-16 units once folded never matches in a list
    and is `400 bad_request` in `mutes`. Of a post the first 16,384 characters are searched, and of
    a registration's words 65,536 folded units count, of its hashtags as many (`400 too_many` in
    `mutes`): one post can name hundreds of registrations whose lists the sender wrote. A thread is
    muted by its root, by the post answered and by the event itself (the NIP had root and own id:
    somebody who mutes a post in the middle means the answers to it), by the post a reaction or
    repost names, not by an `e` tag marked `mention`. People of a public list count whole, as
    before; of the rest the first `max_mute_entries`. None of the three applies to `dm`, whose text
    is closed, nor to private mutes.
43. **Lists read on attached relays.** The NIP lets a gateway read any enabled source and only says
    that the newest list per kind counts; GUIDE §1.2 allowed the question. The gateway asks every
    attached relay, unauthenticated, for the lists the stored settings need: today `kind:3` while a
    category uses `follows` and `kind:10000` with `public_mute_list`; `kind:10002` and `kind:10050`
    only with the sources that use them, which it does not offer. It does not take a follow list
    that nothing filters by, because the SDK's text promises that. Settings (`lists`) and
    `missing_lists` do not say who brought a list. A list whose JSON is larger than
    `max_body_bytes` is passed over, as a client could not send it either. Where up to which moment
    the relay was asked is kept in memory: a restart reads the lists once more, a reconnect only
    changes since an hour before the break. A list signed long ago and published to the relay
    during such a break is therefore found at the next restart. More than one question's worth of
    users (about 970 with a `max_message_length` of 65536) take turns of one probe interval.
44. **Unknown bridge keys.** The NIP says that the gateway fetches the bridge's key document and
    answers `422 bridge_proof` for a key it does not list, not how old the document may be. A
    proof with an unlisted key makes the gateway look again at most once in five minutes for each
    bridge, and everybody who asks meanwhile shares that look. Until the next one the copy answers:
    a bridge that signs with a new key before it has listed it for five minutes can get a `422`,
    which a native app takes for a refusal for good, so GUIDE §3 asks bridges to list keys ahead.
    Where the look failed, nobody knows whether the key is new: `503` with the rest of the five
    minutes, while proofs with listed keys go on from the copy. A bridge that cannot be reached
    while there is no copy, or only one older than a day, is asked once a minute, as long as the
    `503` tells clients to wait, and not every five: nobody can register through it until it
    answers.

## NIP-9A callbacks (`packages/gateway`)

The draft was read again before this was written: PR #2194 still stands at `8034a82`.

45. **What `refetch` allows.** It was consent to fetch an event that a callback left out. An event
    from a callback counts as not public, because only the relay's own word would say otherwise and
    NIP-9A has no word for it. Its push therefore carried neither `from` nor `preview`, for every
    user of every such relay. `refetch: true` now also allows the question whether the public may
    read the event: one anonymous question by id, at the relay that called. The relay learns nothing
    new from it, it has just named the event itself, and the question names no user. It does not
    need `watches_external`, which GUIDE §1.5 asked for before. "Data reaches a gateway in one hop"
    stays as it was.
46. **`max_nip9a_relays`.** New in `limits`, 10 by default, advertised only by a gateway that
    accepts callbacks. More relays than that get `429 limit`, the code for a count in `limits` that
    is reached: every relay is a registration with an address of its own. This is not what the
    other arrays of a request answer (`400 too_many`), and the SDK reads `429 limit` on a create as
    "delete a stale device"; a client that keeps to the advertised limit never sees it.
    One relay named twice is `400 bad_request`: there is one address for each.
47. **The address of a callback.** The gateway stores the SHA-256 of the secret, to find it, and a
    random number of 32 bytes. The secret itself is an HMAC of that number, the subscription's id
    and the relay under a key derived from `GATEWAY_SECRET_KEY`, so Settings can show it at any time
    and a copy of the database gives none away. Encrypting a stored secret would have done the same
    with one more thing that can fail to be read. A new gateway key gives every callback a new
    address at the next start, as it clears private mutes (36): the old ones answer `404`, the
    relays delete their registrations, and clients find the new address in Settings. Keeping the
    old ones would leave addresses valid that the old key and a copy of the database give away.
    `callbacks` has one entry for each of `relays.nip9a`, under the `url` as the client wrote it; the
    same relay in another spelling keeps its address.
48. **Callbacks turned off.** The NIP did not say what becomes of issued callbacks when a gateway
    stops accepting them. It keeps them and answers `503`; with `404` every relay would delete the
    registration, and each user would have to sign a new one. `unsupported` then names `nip9a` in
    every Settings response of a subscription that has some, not only in the answer to the request
    that asked for them. A gateway that never accepted callbacks answers as before, `404 not_found`
    for the address as for any unknown path.
49. **What a `POST` answers.** `200` for a body that is stored, and for one that is dropped for
    good: another relay in `relay`, a subscription that is `gone`. `400` for what is no NIP-9A body,
    `413` over 256 KiB, `429` over 60 a minute (after a burst of 120), `503` where storing failed or
    1 MiB waits for the subscription already (each body counts 1 KiB more than its length). Bodies
    are worked off in the order they came, for each callback on its own, so that neither a slow
    relay nor an address that is flooded holds up anybody else's. There is no limit for all
    subscriptions together: whoever registered with relays that never answer could use it up and
    keep it so, and every other user's events would get `503`. What all of them can take is bounded
    by how many there are (`MAX_SUBSCRIPTIONS_TOTAL`), and the lists each may store are larger. A
    body without its event is stored as its id. One that a fault kept from being judged is tried
    again each minute, and none is kept for longer than 50 minutes: after a long outage an event is
    not told late but reported as a `gap`, because it was accepted. What comes for a subscription
    that is not activated waits in the same way until it is. Dropping it lost events without a word
    wherever `PUSH_ORIGINS` is not set, between a browser's change of the endpoint and the code that
    comes back; `503` would have done for new calls, but not for a body accepted just before, and
    relays may give up an address that answers with errors. An event whose relay the user takes away
    while it is judged is not told.
50. **The anonymous question.** One question by id at the relay that called, if the client allowed it
    with `refetch` or the relay is attached: at most 3 s and never an `AUTH`. Where the event came
    along, only if the push would say more for it: not about a direct message, a NIP-70 event or
    something the settings drop. A found event is public; an `EOSE`, or
    a `CLOSED` other than `rate-limited:` and `error:`, means it is not; anything else is no answer.
    Then the push goes out without name and text, and a body without its event waits for the next
    minute instead of being lost. The connection closes 30 s after the last question. A relay that
    gave no answer is not asked for the same 30 s: at 3 s for each, a relay that is down would
    delay everything that comes from it. 20 connections are open at once at most. When all are busy
    there is no answer, and nobody waits.
    `ALLOW_PRIVATE_RELAYS` does not count for these relays: it is an exception for the operator's
    own, and whoever registers could otherwise make the gateway knock at its internal network.
51. **`callback-degraded`.** The last call decides: a call in another relay's name, without an event
    that could be had, with a wrong id or signature, or with an event that does not name the user
    sets the state, and the next event in order ends it. It wins over `callback-pending`, because
    it says more; a relay that calls without ever having fetched the challenge otherwise stays
    pending, and its events are told all the same. `message` was "the relay's own text"; here it is
    the gateway's, for the relay does not know.
52. **Readiness with callbacks.** The NIP computed readiness "over attached relays only" for a
    subscription without external sources, and also said that a `callback-verified` relay covers a
    group. It now counts both kinds of relay. A gateway cannot know which groups a registration
    names, so a verified relay covers all that are enabled; the client narrows it ("Acceptance").
    Subscriptions with attached relays alone get the answers they always got.
53. **`gap` with callbacks.** Set for each subscription that relays call after more than an hour in
    which the gateway took no calls, down or turned off; and for a `gone` one with each call it
    misses, from the first after its last push, so that a client that revives it knows. A
    subscription has one `gap`, not one for each relay (17 holds here too).
54. **A gateway without an attached relay.** The NIP asks for at least one source, and callbacks are
    one: `ATTACHED_RELAYS` may be empty with `ACCEPT_NIP9A=1`. Such a gateway may offer `dm` without
    a read policy, because the relay that calls has decided who may read. `/healthz` then says
    whether the database takes what relays bring.

## NIP-9A in the browser SDK (`packages/sdk`)

The draft was read once more before this was written: PR #2194 still stands at `8034a82`.

55. **Which relays.** Those the app approved for reading, or the user's NIP-65 read relays, without
    the gateway's attached ones, if their NIP-11 names `"9a"`. The list is looked up once a day. A
    document that cannot be read says neither yes nor no: a relay that is registered stays so, a new
    one waits. Before each sending the document is read again and has to say `"9a"` then: a relay
    that has given up NIP-9A keeps the event like any other and shows it to everybody.
56. **Reading back.** GUIDE §5 asked the SDK to read the event back from the relay. A relay that
    keeps to NIP-9A shows it to its author only, and the SDK never signs in at a relay, so finding
    nothing proves nothing. The app may pass a hook that reads as the user; without one, `OK true`
    and the fetched challenge count, which is what the NIP's "Acceptance" asks for.
57. **How many signatures.** One for each relay, and two for the gateway when it has to give out an
    address: reading the settings and changing them are NIP-98 requests of their own. The SDK names
    the sum before the first and does not go beyond it: a `409 generation` ends the attempt instead
    of reading again, and a request refused with `401` is not signed once more. A filter names the
    kinds of the enabled categories and no others, as the NIP's table of who sees what says, so
    each change of them costs one signature for each relay.
    Reply and mention share their kinds except for one. Until the relay took the new revision, a
    group that gained a kind counts as pending there; one that lost a kind stays covered, because
    the gateway applies the stored preferences to all that comes.
58. **`429 limit` in the SDK.** Point 46 stands. The SDK sends no more relays than
    `max_nip9a_relays` says (10 where a gateway that accepts callbacks names no number), so that a
    create that answers `429 limit` still means too many devices.
59. **An address that changed.** The gateway does not announce it (47). A relay that had fetched the
    challenge and is `callback-pending` again, or is missing in the diagnostics, tells it. The SDK
    then asks for a tap and uses a fresh `d`, because a `d` never goes with another callback.
    A gateway that has callbacks turned off (48) leaves these relays out of the diagnostics too, and
    a page that stayed open does not know of it. So a missing relay counts only after the metadata
    was read again and still says `accepts_nip9a`; otherwise users would sign new registrations for
    addresses that never changed, and the relays would call twice for each event.
60. **What a relay says.** `OK false` comes with a text, and the likely one quotes the address that
    did not answer. The text is shown unless it holds eight characters in a row of the secret. What
    the app's own `publish` throws is not passed on at all: libraries put the event into it.

## The bridge as a package (`packages/bridge`)

61. **One answer for strangers.** An unknown handle, one that is not confirmed, one of the other
    environment and a valid JWT by another key all get `401` with the same body. A gateway never
    reads it as `gone`, so a bridge that lost its table does not end the subscriptions behind it:
    the app finds out at its next start, when it gives its device token, and registers anew.
    Whoever holds the right key learns that a handle is over for 30 days (`410`); after that the
    lease is over too.
62. **Limits that do not tell.** Three codes an hour for each device token, and a `429` beyond them,
    would tell a stranger who knows a token that its phone registered in the last hour. So the
    `429` counts what this client address asked for; when others used the token's codes up, the
    answer is `201` as usual, after the time a push takes, and none is sent. An app has to live with a
    code that does not come anyway: iOS may drop background pushes.
63. **Ten handles for each device token** are counted when the code comes back, not at issuance, for
    the same reason. The code stays good, so the app can revoke a handle it no longer needs and
    send the code again. What is not confirmed is bounded by the codes, three an hour for an hour.
64. **Not used for 90 days.** Used is a push that Apple took or a word from the app. The app gives its
    device token at each start (`PUT …/token`, answered `200` without a push if nothing changed), so
    a quiet account on a phone in use keeps its handle. One that is over answers `410` for 30 days
    like the others; without that its gateway would go on sending into nothing.
65. **The time in Apple's `410`.** Apple names the moment at which it last knew the token as invalid,
    and says that an app may get the same token again. A token the app has given after that moment is
    kept: `503`, and the gateway repeats.

## Every gateway, and no names

66. **The version stands in `blind`.** A proof has no field for its version: `blind` is there or it is
    not. A member that says `2` could contradict it. A gateway from before version 2 ignores
    the unknown member, computes the array of version 1 and answers `422 bridge_proof`, so nothing
    is taken by mistake; apps look at `features` first. The reference gateway names
    `blinded_proof` there only if it asks for proofs at all: where it does not, its document stays as
    it was, to the byte.
67. **What the hash is made of.** Two values of 32 bytes each, so a plain SHA-256 over both has no
    ambiguity, and 256 random bits leave nothing to try out, although every pubkey is known. The
    app draws `blind` anew for each proof: the same one twice would show the bridge that two proofs
    are for the same person.
68. **A bridge nobody listed is bound to a proof, not to its document alone.** Without a
    `bridge_proof` the answer stays `422 endpoint`, as for a browser's unknown push service, and no
    document is asked for. Where a gateway has no `push_origins` at all every origin is
    accepted already, so the reference gateway refuses `ACCEPT_BRIDGES=1` there.
69. **One answer for all that is no document.** The NIP says `503 bridge_unavailable` if the document
    cannot be fetched. For a host nobody listed a `404` could just as well be a final `422`; it is
    `503` too, because the differences would tell whoever asks what a name resolves to inside
    the gateway's network, and which ports are open.
70. **What waits for an activation** is counted as pushes of the last hour that no activation
    followed, not as rows: a subscription that was created and deleted again has sent its push.
71. **A bridge stays one.** The NIP forbids `gone` on `401`/`403` from a bridge. What a bridge is
    could be read from the configuration, but that changes: the operator turns `ACCEPT_BRIDGES`
    off, or takes an entry away. So the subscription keeps that a proof held for its endpoint.
    The other way round, a browser's push service that is taken out of `PUSH_ORIGINS` does not
    become a bridge.

## Outside relays (`watches_external`, GUIDE §1.14)

72. **Asking on instead of halving.** GUIDE §1.13 halved a truncated answer at once. With 1,000 people in
    a question and an outage of some hours that ends in single users, or in a `gap` where the relay's
    subscription limit leaves no room to split, although the relay has every event. `until` at the
    oldest one received gets them with one more REQ each, so that comes first, on attached relays as well. Five
    answers of 500 on top of the first bring close to 3,000 events. A `gap` now covers only what was
    not reached, and is told for a user who is alone in the question too: before, a single user's
    answer at the cap counted as whole.
73. **`max_read_relays`** is new in `limits`. "For each registration" is read as for each of its two
    lists, `kind:10002` and `kind:10050`, because only one of them matters to a filter group. A user
    with more read relays than that gets `degraded`, never `ok`: the NIP forbids `ok` while a
    relay of the user's lists is `not-covered`. It is true, and it will not change; clients can
    show the `message` of these relays.
74. **A challenge is no refusal.** Many public relays send `AUTH` to every new connection and then
    answer public questions all the same. By the NIP's table, a quiet user's public group
    would be `auth-required` at each of them until somebody mentions the user. An `EOSE` is an
    answer, so the table now says that a challenge alone does not count for `public`. For `dm` it does.
75. **Wanted from when on.** The baseline of GUIDE §1.4 rule 1 begins with the first REQ. Between the
    registration and that REQ lie a connection, a turn after a start, or days without a place. The
    gateway keeps the time at which a registration came to want an outside relay (`anon-b` among
    the checkpoints) and begins there. For messages, whose dates are blurred, nothing can be told from
    before the first REQ: they are marked as seen, and a wait of more than an hour is a `gap`.
    They are seen for the whole registration, so that no copy rings from elsewhere. But if a relay that was
    read before is away, or waits for a phone that sleeps (107), one of them may be what it got meanwhile,
    and it does not ring from there any more. A personal gateway tells that as a `gap` too, if the date of
    the message allows it: since the relay was last read, or, where the person was never signed in, since
    that was wanted. What such a relay shows without a sign-in does not count, because it may hold others
    back, and one that never asks for a sign-in is no exception. One that has waited for less than a minute
    owes nothing yet: of two new relays one is always the first, and nothing was missed. A gateway for many
    tells nobody, so there such a message is lost without a word: whether there was one cannot be known,
    most often there was none, and a `gap` never clears (17). To let it ring, the seen ids would have to say
    where they were found.
76. **Lists and readiness.** The NIP wants "no list the group needs" missing, and says which only for
    relays without outside sources. Read here: the relay list of an enabled source, and
    `kind:3` where `follows` is used. A missing mute list does not count, because a client cannot
    supply what its user never made, and the registration would be `degraded` for ever.
77. **Relays of lists nobody asked for.** With any outside source on, the relays of a `kind:10002` or
    `kind:10050` the gateway holds are listed as `not-covered` with empty `sources` if none of the
    enabled sources reads them, because the NIP forbids `ok` then. Without outside sources they are
    ignored, as before.
78. **`dm_relays` while messages are off.** The metadata has no field for "outside relays, but no
    messages there". A client sees that `dm` is missing in `preferences.categories`; where an
    attached relay or a callback brings messages it is there all the same, and `dm_relays` is then
    answered with `unsupported`, like any source that is not offered.
79. **Who left stays in an open question for up to an hour.** The NIP forbids to open REQs about a user
    outside the enabled sources, and a merged REQ that is open names many. Sending it anew at once
    for each of them would let a thousand people's questions follow one person's change. So it is
    sent anew once an hour at most, and what comes for them until then is dropped unread.
80. **A new list of relays reads the old ones for up to a minute more.** The order of GUIDE §1.1 ("new
    relays before retiring old ones") wins over the NIP's "enabled sources" for that minute. When a
    source is turned off, it does not.
81. **What a refusal is.** The words `blocked`, `rate-limited` and `restricted` are looked for anywhere in
    a `NOTICE`, whose text is free, and in a `CLOSED` that is not `auth-required:`. HTTP `403` and `429`
    count where the WebSocket is refused. For the NIP-11 document only `429` does, because a proxy
    often serves nothing but WebSockets and says `403` to everything else.
82. **Ten in a row.** A relay that takes most questions and refuses one now and then must not end at
    one attempt a day, and one that accepts each connection only to close it must. So neither a connection nor an answer ends
    the row by itself, but answers for as long as the last wait was (an hour at most).
83. **`rejected` or `not-covered`.** A relay that refused is `rejected`, with its own words, as a refused question
    always was in the reference gateway. Where the gateway decides (nothing came for three days, the address
    never answered, a flood, five connections to that host, left out by the operator) it is `not-covered` with the gateway's words.
84. **A name that never answered** is known by what is stored: a relay that ever covered somebody has a
    checkpoint. Otherwise a restart while a good relay is away for a minute would leave it alone
    for a day. The operator's fallback relays count as known.
85. **A budget for live events.** 50 a second would turn each longer outage into a refusal of the gateway's
    own: a relay with 3,000 users brings thousands of events when it is asked what was missed.
    They were asked for, so they have a bound of their own (89). Everything else counts: events that are
    new, unasked, forged or too long.
86. **Checkpoints move every ten minutes** on a quiet outside relay, although GUIDE §1.4 says with each
    probe. Ten thousand people at six relays are 60,000 rows a minute otherwise. After a crash a
    catch-up reads ten minutes more, and the seen ids sort out what was told.
87. **The SDK asks nobody to sign for a source alone.** `relaySources` goes along with the next create or
    change. A site that turns it on would otherwise make each of its users sign on their next visit.
88. **A click does not open the operator's relays.** An event that only a fallback relay has is not found by
    the SDK, which reads relays the user or the app approved. The app can name them in `relays`.
89. **An answer without an end.** If answers cost nothing, anybody can name a relay that never sends `EOSE`
    and fill the disk with it. Per relay 30,000 answered events may come at once, ten minutes' worth of the
    50 a second, and then those 50. Over that the relay is read slowly and not left: its checkpoint is
    frozen until the `EOSE`, so to come back later would mean to read the same events again.
90. **When a question has failed.** GUIDE §1.1 says after 15 seconds. That is meant for silence. A relay that
    still brings the answer to the question before is not silent, and asked again it brings everything
    twice. Only events from before the question extend its time: new posts come also at a relay that
    has lost the question.
91. **What was never owed.** An event from before the registration is dropped as stale (GUIDE §1.4 rule 5), and
    drops after a disconnection were a `gap`. With the margin of an hour, each reconnect in the first
    hour could find one, and a `gap` never clears. It is none now, on attached relays as well. On outside
    relays a catch-up also stops at the time from which the relay was wanted (75).
92. **A refusal of messages only.** "Restricted" in answer to a question for closed messages is the usual
    rule of such relays, and says nothing about posts. Where both are asked for, only messages wait.
    Where a relay is asked for messages alone, it is left as a whole as before.
93. **`message` and `rejected` in the NIP.** The NIP had `message` as the relay's text except with two
    states, but a refused connection or a NIP-11 document has no text to quote. It now says that
    either may speak. `rejected` was an extension of the reference gateway and is in the table now.

## Personal gateways

94. **"Never AUTH" is about the gateway's own key.** The NIP forbade every sign-in at an external relay,
    because a gateway for strangers has nothing to sign in with but itself, and that is nobody a
    relay knows. A gateway for one person can be given that person's word. The rule now names the
    key that may not be used, and says where the user's may.
95. **`quiet` as the user.** The NIP let only a connection with the read grant claim it. A relay that took
    the user's sign-in and has nothing says so to the person it would tell, so it counts as covered.
96. **No new state.** A signer that is silent, refuses or signs something else is `auth-required`, which is
    true: the relay wants a sign-in and has none. `message` says whose turn it is.
97. **`user_auth` stands for the mode, not for a pairing.** Whether a signer is there right now would tell
    everybody who reads the metadata when the owner's messages are not watched. The owner reads it in
    the diagnostics.
98. **Fallback relays get no sign-in**, also with the user's word at hand: they are the operator's choice
    and stand in no list of the user. The same address in the user's own list gets one.
99. **Open: a fuller push for one's own gateway.** What was read as the user rings without `from` and
    `preview`, because the NIP keeps them for what the public may read. The body of a push is
    encrypted for the user's own device, so a personal gateway could put the name and text of a
    members' post in it and tell nobody new, except where a bridge or a Service Worker keeps
    more than it should. Nothing is built; it needs a rule in the NIP first, and a word on lock screens.

## The sign-in

The state table of a connection that may sign in (`packages/gateway/src/relay/connection.ts`, `#onChallenge` to
`#forgetSignIn`). It is on paper because a mistake here costs messages or signs too much. Somebody who did
not write it has checked it against the code, state by state, and found one fault (105); a change is to
be checked in the same way. "Own" is the gateway's own key at an attached relay; "user" is a personal
gateway at an outside relay, whose signer may be asked only now and then (105).

| State | `authPending` | What the relay sends on it counts |
| --- | --- | --- |
| **open**: no challenge yet | no | as `unverified` |
| **asking**: the signer has the newest challenge | yes | not |
| **sent**: `AUTH` is out, `OK` is not in | yes | not |
| **signed in** | no | as verified |
| **failed**: the newest challenge has no answer the relay took | no | not |

| What happens | open | asking | sent | signed in | failed |
| --- | --- | --- | --- | --- | --- |
| A new challenge | asking, or failed if the signer may not be asked: the first one of a connection makes no wait shorter | the open question is dropped; asking with the new one, once the signer is done with the old | as in asking; the late `OK` is ignored | own: asking. user: kept, nothing else happens | asking, or failed |
| The same challenge again | does not happen | nothing | nothing | nothing | nothing |
| The signer answers, and the check holds | | sent | an answer to a dropped question: thrown away | as before it | as before it |
| It is silent for 20 s, says no, or the check fails | | failed | | | |
| It answers after these 20 s | | | | | the answer is not sent. user: signed, it may be asked again at once (112); a no counts as one. If they have said the opposite to a newer question, neither (113) |
| user: they tap for it (106) | the next question needs no wait | the question goes to the signer once more | as in open | as in open | asking. While two questions have no answer (113), the newer one goes to the signer once more |
| No relay of a remote signer is there | nothing | failed after 20 s | nothing | nothing | user: not asked until one is back |
| `OK` true for our event | | | signed in; every REQ goes out anew | | |
| `OK` false for our event | | | failed | | |
| user: `CLOSED restricted:` to a REQ | a refusal, as at any outside relay | as `auth-required:` | as `auth-required:` | a refusal, as at any outside relay | as `auth-required:` |
| `CLOSED auth-required:` to a REQ, or an `EOSE` that says there is more after a sign-in | the REQ waits for a challenge | it is sent anew once signed in | the same | user: asking, with the challenge that was kept or the next new one. own: the REQ waits for a challenge | it waits |
| Time passes until the signer may be asked | | | | | user: asking. own: nothing |
| The socket closes | ends | the question is dropped | ends | ends | ends |

- An answer is used only if the question is still the connection's: each question has a token of its own,
  and a new challenge, a new socket and the end of a connection drop it. So nothing signed for one socket is
  sent on another, and nothing for a challenge that is not good any more.
- Every new question makes a new epoch. A REQ from an earlier epoch never moves a checkpoint.
- A relay that takes `AUTH` and never says `OK` leaves it at "sent": nothing counts, until the socket closes.
- "Counts" is about coverage, and what the diagnostics may claim. A new message that a relay brings without a
  sign-in rings in every state. So a closed socket is opened again whatever the signer does, with the waiting of
  any outside relay. One case is left out: the relay sent a challenge, there was no sign-in, and it has never
  sent an `EOSE` without one. There is nothing to read there, and it waits until the signer may be asked, or
  for an hour, in case the connection was only cut off too early to tell.
- How far messages were shown without a sign-in is kept in a checkpoint of its own (`priv-u`), which claims
  nothing and is no coverage (107).
- "Restricted" is what some relays say to whoever is not signed in ("does not serve kind-4 to unauthenticated
  users"). Taken for a refusal, it ended the connection on which the signer was being asked, each time anew.
  Said after the sign-in, it means the user. Said before any challenge, there is nothing to sign.

100. **A challenge that names another relay.** It is a text like any other. The `relay` tag is the address we
     connected to, so what is signed is worth nothing at the relay it names, unless that one does not look
     at the tag. NIP-42 tells relays to look.
101. **A second challenge on a connection that is signed in.** NIP-42 says a sign-in holds for as long as the
     connection. The gateway's own key answers all the same, as ever; it costs nothing. A user's signer is
     asked only once the relay refuses something, or a relay with a new challenge each minute would ask it
     1,440 times a day.
102. **The check is the same for both keys**, with the relay and the challenge as the only two tags, in this
     order. A signer that sorts them or adds one has not signed what it was asked to.
103. **A place of its own for the person.** Signed in as somebody, a connection is another place in the watch
     set than the anonymous one to the same relay: with its own waiting after a refusal, its own
     checkpoints, and one person's questions only. A second person at the same relay would get a third
     one. `max_extra_relays` relays, those of two lists and both kinds of connection are 60 at most.
104. **Which relays want a sign-in for posts** is learned from what they do (`CLOSED auth-required:`, NIP-11,
     `auth` in an `EOSE`) and kept in the checkpoints, so that a restart does not have to be refused again.
     Not learned: a relay that leaves out what the public may not see and says nothing. Its other posts
     ring, and nobody knows what is missing.
105. **How often a signer is asked.** Once for each connection to a relay that wants a sign-in; a connection
     holds for hours or days. One that ends every connection after a minute, or refuses again after each
     sign-in, gets six answers at once and then one in ten minutes: 150 a day at most, for this relay alone.
     A signer that does not answer is asked again after 5, 10, 20 minutes and so on up to 6 hours, that is
     10 times on the first day and 4 on each day after it. A challenge that comes meanwhile may end the wait
     after five minutes, but not one that comes because we connected again: at a relay that hangs up on
     whoever does not sign in, each wait would be five minutes long. The price of one in ten minutes: a
     relay that ends every connection after a minute and shows nothing without a sign-in is read one minute
     in ten, and rings that much later. A key file has nobody to spare, so it may sign every 30 seconds,
     which is enough for such a relay. A no is not asked again until the person taps or pairs again. It is
     written down, so an update does not ask either.
106. **The user is there** when they tap "Send a test notification", which needs their device's token.
     It asks once more at every relay that waits for the signer. A no is taken back by such a tap or by a
     yes, and by nothing else: that another question has no answer does not make it a maybe.
107. **From when on, signed in.** For posts from where the anonymous connection came to, or was wanted,
     since the relay may have refused it for hours. For messages from the moment there is a signer: what lay
     there before is taken for read, as with every first question for gift wraps (75). Between that moment
     and the first sign-in lies a person who has to find their phone, and not only a connection. Dates are
     blurred into the past, never into the future: a gift wrap dated after the moment is new, and rings. One
     dated in the two days before it may be either. It does not ring, and if the first sign-in took more
     than a minute it is told as a `gap`, without the hour of note 75. Where there is no such message at a
     relay, its sign-in leaves no `gap`, unless it took nearly two days: the question cannot reach back that
     far then (17). The exception is a relay that answers for messages without a sign-in too. What it had was
     seen when it first did, so what it shows that way later is new, and rings: after a lost connection, a
     restart, or a signer that came meanwhile. A connection is always asked before the sign-in, so this needs
     no knowledge whether a relay shows all, some or nothing without one. If the sign-in is faster than that
     first answer, what is not seen yet may be either, and is a `gap` if the relay was last read more than a
     minute before. One that is being read when the signer comes was read until then, though its checkpoint
     may be ten minutes old (86). The limit of that is a connection that is dead without anybody having
     noticed, for one probe interval at most: it counts as read until the signer came too. A message that was
     lost on it in that moment may neither ring nor be told, if the sign-in is then faster than the relay's
     first answer. If the right was gone for more than a minute and is given again, a message that came
     meanwhile to a relay that refuses everybody without a sign-in is told as a `gap` too (108).
108. **Without a signer again** the person's checkpoints go. They say how far their messages were read as
     them, and who takes the right away should not find it in the database. That holds for each of their
     registrations, also one that is `gone` or has messages turned off, and if nothing runs when the right
     goes, it is done at the next start. Each relay is asked without the sign-in from then on, and what it
     shows so rings if it is new. Whether a relay answers so is not known before: the first question for a
     device that comes while the relay is signed in goes out signed in, and a slow answer may come after the
     sign-in. But no time is needed to tell what is new. Everything that was read is among the seen ids, and
     these go back four days, of which a gift wrap's date takes two. So the anonymous question goes on from a
     day before the right went, or from the first question if that was later, or from how far the relay was
     last read without the sign-in. A relay that never answers without one leaves only that in the database:
     when the right went, and since when somebody was read, but not until when. If they had not been read for
     more than a day by then, because the gateway stood still or the relay was away, that much can be seen: the
     question goes on from two days before, as far as the seen ids can tell, and the rest is told as a `gap`. A
     registration that is not read just then keeps only how far the relay was read without the sign-in. Where
     that never was, it begins anew when it comes back, and what came meanwhile is taken for read without a
     word. Another signer for the same person goes on where the one before was.
109. **Both connections bring a post** where the relay shows some of it to everybody: the seen ids sort that
     out. If the signed-in one is first, the event is asked for by its id on the anonymous one, and rings
     with name and text if it is there.
110. **A client of our own for NIP-46.** `nostr-tools` has one. It opens sockets without looking where a name
     leads, numbers its questions in a row, and asks into the void when no relay is there. Its
     encryption and its writer of `nostrconnect://` addresses are used, the rest is written here.
111. **What a signer allows cannot be read.** NIP-46 has no answer that lists it. So "not more than was asked"
     is kept on our side: five methods have a name in the program (`connect`, `get_public_key`,
     `sign_event`, `switch_relays`, `logout`), `sign_event` is only sent for a sign-in, and nothing about
     permissions is stored.
112. **A late answer.** The question to a phone lives for five minutes, of which the relay's side waits for
     20 seconds. What comes after that cannot be sent any more, but somebody has just looked at their phone:
     the next question follows at once, and they can say "always". Only once until a sign-in worked or they
     tap, or a signer that needs 25 seconds each time would be asked without end.
113. **Two for one relay** can lie on a phone if its owner taps "Send a test notification" or "Ask my signer
     again", or opens the setup page, within five minutes of a question they did not see. However often they
     do, there is no third: they answer one of the two, and the one that can still be used follows (112).
     Without them the one before has run out (`expiration`, NIP-40), for signers and relays that look at it.
     Relays are not expected to keep such events at all, so for a signer that was closed both may be lost, and
     nobody here can know. A tap therefore sends the newer one again: the same question with the same id, by
     which a signer that has it knows it, in an event of its own that is good for a minute, since a relay
     may pass the same event on only once. If two were answered, the newer one counts. Whoever approves
     that and then clears the other one away with a no has signed in, and has not refused.
114. **A signer whose relays are gone** is not asked, and its silence does not count: nobody has to wait six
     hours after an outage of one hour. The diagnostics say that it cannot be reached.
115. **Relays of a signer that want a sign-in themselves** cannot be used. The key the gateway has for its
     signer could do that and tell them nothing new, but it would be a third key that signs in
     somewhere. Whoever pairs finds out at once, and takes another relay.
116. **The key of a pairing is sealed with the gateway's key**, as private mutes are, so a copy of the database
     alone cannot ask the signer anything. A new gateway key therefore ends the pairing, without a
     `logout`: the old session stays in the signer's list until its owner takes it out.
117. **Any error is a no.** Signers have their own words for "not allowed", "locked" and "I do not know you",
     and none of them is better asked again by itself.
118. **An end at the signer** is noticed at the next question. To ask now and then whether it still holds would
     wake a phone for nothing, so what is signed in lasts until its connection ends. Whoever wants it to
     end at once does it here.

## Setting up a personal gateway

119. **The first code is printed, not logged.** The log has no secrets, and is what people send to somebody who
     helps them. The code goes to the standard output beside it, where `docker logs` shows both. It opens a
     page that shows its owner's relays and can end a pairing, but cannot give the right to sign in to
     anybody else: only a signer of `OWNER` can be paired.
120. **A code for each start, until a signer is paired.** Only its hash is stored, so the second start cannot
     print the first one again. It prints a new one, and the one before is worth nothing. After the first
     pairing no start prints any, also when that pairing was ended: an old log should open nothing.
121. **Five codes a minute from one client**, not from all together. Nobody guesses 128 bits either way, but
     with one limit for all a stranger could keep the owner out.
122. **Whoever can write to the database can open the page.** The commands of the admin tool make themselves a
     session of a minute there and then use the page's own addresses on the loopback. A second door, a
     socket or a port, would need its own lock. They have the machine already.
123. **The commands ask the running gateway** (`LISTEN_HOST` and `PORT`). `unpair` works without it: it deletes the
     pairing in the database, says that the signer has not been told, and a gateway that runs all the
     same notices within a minute and does the rest.
124. **No relay of ours for `nostrconnect://`.** Whoever pairs with an address of the gateway has to name a relay
     that their signer uses, or the operator names some (`SIGNER_RELAYS`). A default in the program would
     send everybody's first contact to one stranger who never agreed. An address of the signer
     (`bunker://`) brings its relays along.
125. **"Delete everything"** ends the pairing, stops, and deletes the database and the file with the keys. Then
     the program ends. If something starts it again it is a new gateway with a new code. What the
     operator has set by hand (keys in the environment, `OWNER_KEY_FILE`) it cannot delete, and says so.
126. **Keys made by the gateway itself** are for this mode only. A gateway for many has an operator who backs up
     its keys apart from the database; the person who runs one for themselves loses the paper they are
     written on. The price: a copy of the whole volume holds the key and what is sealed with it, so it
     is as good as the pairing. A copy of the database alone is not.
127. **`403` before `404`.** The NIP answers `404` for a subscription of somebody else. At a personal gateway
     everybody but its user is somebody else, whatever they ask for, so every request another key signed is
     `403 closed`. Requests with a bearer token are answered as everywhere: only the user's devices have one.
128. **Metrics of one person.** Counters of a gateway for many say how it is; those of a gateway for one say
     when that person gets a message. So a personal gateway answers `401` at `/metrics` until there is a
     `METRICS_TOKEN`. A proxy of one's own would not pass `/metrics` on, a hosting platform passes everything.
129. **An address nobody knows beforehand.** Platforms give a service its address when they make it, and say it
     in a variable of their own. `GATEWAY_ORIGIN` may therefore name another variable (`$NAME`), for the
     program and for its commands alike. The program knows no platform by name.
130. **Who the client is, behind somebody else's proxy.** With `TRUST_PROXY=1` it is the last address in
     `X-Forwarded-For`. On some platforms that one is the platform's own, so all clients would share the five
     tries for a code (121). There `TRUST_PROXY` takes the name of the header that has the client: at Fly.io
     `Fly-Client-IP`, at Render `CF-Connecting-IP`, which [its guide](https://render.com/articles/host-pocketbase-on-render)
     says to trust, unlike the first address in `X-Forwarded-For`, which a client can make up. Neither was
     tried on a running service.
131. **Started as root, for a moment.** Some platforms mount a volume for root alone, and the image's user could not
     write to it. Only there the image starts as root (`START_AS`, or the user the platform sets), hands the
     volume over and gives up its rights before the program begins. By default it never has them.
132. **Two volumes in the compose file**, one of them worth keeping. In one alone the proxy, which faces the
     Internet, could read the gateway's keys. The other has the certificate, and the proxy gets a new one
     without it.
133. **No secret key at a platform.** Whoever runs the platform can read what a program there reads, also a file
     that is called a secret. A pairing can be ended, a key cannot be taken back, so the files for
     platforms do not ask for one, and the page for hosts says never to take one.

## Categories that have to be named (`opt_in_categories`)

A proposal. The reference gateway advertises each of the three from the version on that can judge it: `quote` always,
for it needs nothing but the event, `zap` and `post` where the operator has them on (151, 159). A client from before finds a field it
does not know, and nothing else changes.

134. **Why a second field.** A create without `categories` means "all advertised but `dm`", and the SDK in use offers
     its users what it finds in `categories` and knows by name, `zap` among them. A new name there would ring on
     phones whose owners were never asked. An old client does not read the new field, and one that does not find it
     changes nothing. `features` would have done to announce it, but not to say which categories.
135. **`zap` moves.** The NIP's table had it among the others. We know of no gateway that offers it, so
     nobody loses anything when it stands in `opt_in_categories` alone. A site can already ask the SDK in use
     for `zap`: it looks in `categories` and does not find it.
136. **What a receipt has to show.** NIP-57 says SHOULD for the description hash, and asks for the amount only where
     the request has one. Here the hash is required: without it the server's signature would vouch for an
     invoice and a request that need not belong together. An invoice without an amount is no zap, because the
     push would have to name a sum that nobody has checked.
137. **Whom a zap is from.** The receipt is signed by a server, so `from`, `follows`, mutes and "never the user's own"
     would all look at the wrong key. They look at the request. `anon` is no tag of NIP-57, but where it stands, the
     key was made for this one zap, and its name would be a riddle on a lock screen.
138. **Once for each payment** is by the invoice, not by the id of the receipt, which a server can publish again
     with another date.
139. **Quotes without a fetch.** Whose post is quoted is read from the `q` tag, as the author of a parent is from the `e`
     tag (GUIDE §1.3). Where a client leaves the author out, the only `p` tag decides. "A quote that also answers is a
     reply" is read as: that answers the user. An answer to somebody else that quotes the user is a `quote`, for
     until now it was a `mention`.
140. **A category without a `p` tag.** "Candidate events are addressed to the user by a `p` tag" was a rule without an
     exception, and clients check it before they open an event. For `post` they check the author against
     the list they sent: otherwise a gateway could call any event a post of somebody they know.
141. **A list of its own, by the token.** In `preferences` it would cost a signature for each bell, and an older client
     that changes one box would send the object back without it. Whoever holds a stolen token can now make the phone
     ring for posts of others. They could end the registration before, and they cannot read the list.
142. **The list ends with the category.** A PATCH that leaves `post` out deletes it. Kept, the operator would know for
     months whom somebody once wanted to hear of. So a list without the category is refused (`400 preference`),
     and turning it on again takes one more request by the token, which the client can send without asking anybody.
143. **Nobody is shown the names**, not even who holds the token: the client has them, and what no answer contains
     no log of answers can leak. `author_count` is there so that a client notices a gateway that went back to
     an older copy of its database, or a second request that was lost.
144. **`404` for a path that is not there** looks like "your subscription is gone", after which clients register anew. A
     gateway from before this text cannot answer otherwise, so the client has to look at `opt_in_categories` first.
145. **What a new post is.** `kind:1` that answers nobody, and articles. Not pictures, videos or polls of other kinds: a
     client checks the kind against the category, so a kind added later would ring as "something new" on every
     client from before. Answers and reposts are asked for once for the whole list, not for each person.
146. **Which relays.** Only those that are read for this registration's sake or somebody else's, and that it has turned
     on. So a post does not ring if its author writes to none of them. To look for the relays where people
     write would mean one connection more for each of them, at relays that nobody turned on, and would tell
     these whom somebody wants to hear of. Whoever has `post` and nothing else on, at a gateway where nobody
     else shares their relays, gets posts from attached relays only; the diagnostics say `not-covered`.
147. **Never with a sign-in.** A post that only members may read does not ring as `post`, at a personal gateway either,
     although it could read it. Signed in as the user, the question would name both the user and whom they watch. The
     read grant is for events addressed to users, and its default policy denies everything else anyway.
148. **A group of its own in the diagnostics.** Counted as `public`, a relay without room for these posts would make
     `readiness.public` `degraded` although every answer to the user arrives. The third member is there only while
     `post` is on, so a client from before never sees it.
149. **Relays for messages in the SDK.** The metadata do not say whether a gateway takes `dm_relays` (78). The managed
     API (`relaySources: { dmRelays: true }`) sends it where `watches_external` is on and `dm` is offered. That is
     exact for a personal gateway. One that gets messages from its own relays alone, and watches outside relays for
     posts, answers `unsupported`; nothing is stored, and the next change of the settings brings the source again.
150. **What a `q` tag says.** Where it names an address, the author in the address counts, and not a fourth element
     that says otherwise: the address is what the quoted post is found by. With several `q` tags one that names a post
     of the user is enough. Neither the author nor the quoted post is looked up, so whoever writes a false author makes a
     mention look like a quote, as they could already make one look like a reply. The two are told alike.
151. **Zaps are the operator's to offer** (`ZAPS`, off unless `MODE=personal`). To check a receipt the gateway asks a
     server that a user names. An operator who updates should not find such requests in a log without having
     asked for them, as with bridges that nobody listed and outside relays. Turned off, the category stays in stored
     settings, as the NIP wants, and neither a relay nor an address server is asked for it.
152. **`lud16` before `lud06`.** The NIP says "or". Clients show and change `lud16`; an old `lud06` often stays
     behind it and names a server the user has left. So `lud06` counts only where there is no usable `lud16`.
153. **The document lies in memory only**, and is read ahead at the start and once a minute for whoever needs it, not at the
     moment something changes. A restart costs one more question for each address, and a zap in that minute waits
     three seconds at most. In the database it would have been one more thing to upgrade and to delete. A server
     that does not answer in time gets no second try for the same zap.
154. **Two reasons, two counters.** `zap-invalid`: the receipt contradicts itself, or a key signed it that the document
     does not name. `zap-unchecked`: there is no address, or its server gave no document. Many of the second say
     something about the gateway's way to the Internet, many of the first about somebody who tries.
155. **What of an invoice is read**: its checksum, the amount, the payment hash and the description hash. Not its
     signature, which says who gets the money, and not the network it is for: both are the business of the
     server that signs the receipt. A `p` or `e` tag that a receipt has and its request has not makes it invalid.
156. **Once for each payment, on each phone.** The payment hash is kept beside the seen ids of a registration, so
     somebody with two phones hears of a zap on both. Only a zap that was told is remembered: if the first receipt
     was forged or late, the next one still rings.
157. **Three kinds of questions at outside relays.** The text had receipts in a filter of their own. Each question has
     its own checkpoint here, and a second one for each user with `zap` would cost relays more than the reposts and
     reactions that are asked for along with receipts and sorted out here.
158. **A missing profile** makes `readiness.public` `degraded` at outside relays, like a missing follow list with
     `follows`: without it no zap rings. One that is there and names no lightning address does not, and the
     diagnostics have no word for it. A client that offers the switch can look into its user's profile itself.
159. **Posts are the operator's to offer** (`POSTS`, off unless `MODE=personal`), like zaps. The list says about somebody
     what no public event does, and relays are asked about people who never heard of this gateway. An operator
     should have decided that, and not find it after an update. A gateway that reads no relay does not offer it, whatever
     the setting says. Turned off, the lists stay as the settings do, until the operator deletes them (`clear-authors`); how far relays
     were read is forgotten, so that nothing old rings when it is turned on again.
160. **Since when.** "Nothing notifies that was posted before its author was named" is read for answers and reposts as well:
     they count from the moment at which they were asked for, also of people who had been on the list for long.
     An article counts from the earlier of `created_at` and `published_at` (NIP-23), so a correction does not
     ring.
161. **Passed over is not seen.** What a signed-in question or a relay's call brings by somebody on the list, and is
     nothing to the user by the other categories, is not noted as seen: the question by `authors` brings it again and may tell it. The
     same holds in the moment before the first `EOSE`. Mutes are looked at each time and come out the same.
162. **No `gap` for posts.** `gap` is one for the whole registration, and with it `readiness.public` is `degraded`. A post of
     somebody else that came too late would look like answers that were lost.
163. **Not the relay's words.** The NIP has the relay's own text in `message`. For `post` it is always the
     gateway's, because a relay may repeat the question it refuses, and an error in an answer names people. A `NOTICE` belongs to no
     question and can end up with every user of the relay: keys are taken out of it.
164. **How many.** 50 for each registration, 10000 names on all lists together (`MAX_AUTHORS_TOTAL`), and ten changes
     a minute for each registration (`429 rate`). Over the cap for all: `503 capacity`, as for registrations, for the
     client can do nothing about it. Somebody whom others named already counts again, though relays are asked for them
     once: at the cap, or by a metric that everybody may read, a stranger could otherwise learn whom somebody here named.
165. **Where nobody else is, it ends.** A relay that is open only because somebody else wants it is hung up when they leave,
     and how far it was read for `post` goes with it. Opened again, it is read from then on: the posts of the weeks
     between are no news. The lists of a user who has only `post` on are read at such a relay as at their others.
166. **Who gives way.** The NIP says nothing about a relay without room for all questions. Here those for posts end first, before
     the one for the users' own lists, and stay away for a day where a relay finds the questions too many. `not-covered`
     says so. Any other refusal of theirs is heeded for them alone, with the waits of GUIDE §1.14: the relay goes on being read
     for its users.
167. **The SDK knows them only where a site hands them in** (`optIn: optInCategories(...)`), as with `relaySources` (87).
     The app keeps the choice, for it has to show it, and is asked before every create and every change. An app that
     cannot tell at that moment changes nothing: what the gateway holds goes along as it is, since `preferences` is
     replaced as a whole. No signature is asked for because of these categories alone.
168. **`quote` takes the sender filter of `mention`.** The NIP lets each category have its own. But a quote is a mention
     to whoever has `quote` off, and a user who keeps strangers out of their mentions would let them back in by
     turning on a switch that sounds like less. An app that wants two values uses the low-level API.
169. **When the list of people is sent again**: after every create, whatever `author_count` says, for a registration that was
     taken over may hold as many other people; otherwise when the number differs. A list that does not arrive with a
     create or a change counts as a change left over (`pending`), because the user was told that these people ring. The
     create or the change itself stands: reported as failed, it would be signed for again and again while a list is refused.
170. **A gateway without `post` is not asked** by `updateAuthors`. One from before answers `404` for a path it does not
     know, which a client reads as "this registration is gone". The SDK answers `400 preference` itself, as a gateway
     does while `post` is off, and nobody learns the names who has no use for them.
171. **What a click on a `post` may open.** Its event names nobody, so the author has to be on the list, and the failure is
     called `recipient` as for the others. While the app cannot tell whom the user named, nothing opens.
172. **A category that is in both lists** of the metadata, as an earlier draft had `zap`, is an ordinary one: it is on for a client
     that names nothing, so it is no switch that is off at first.
173. **Moving to another gateway.** A category that has to be named is a loss only where the new gateway does not offer it at
     all. The list for `post` is with the app and not in the settings, so `switchGateway` does not carry it, and the
     app sends it after the move.
174. **Which address was paid.** A server signs the receipts of all its customers with one key, so somebody could pay
     themselves there and have it told as a zap to the user. The request's `lnurl` settles it where it is there: NIP-57 has it
     as optional, and says SHOULD for the comparison. Here a readable one has to be the `lud16` or the `lud06` of the
     profile. Clients that leave it out, or write something else into it, go on ringing: so do those who lie by leaving
     it out, and there is nothing in a receipt by which to tell them.
