NIP-WP
======

Nostr Web Push Gateway
----------------------

`draft` `optional`

A **push gateway** is an HTTPS service that watches relays for a user and delivers notifications to the user's devices with Web Push (RFC 8030, RFC 8291 `aes128gcm`, RFC 8292 VAPID). This NIP fixes what clients, relays, bridges and gateways need to interoperate: discovery, a registration API, a preference vocabulary, the push payload, use of [NIP-9A](https://github.com/nostr-protocol/nips/pull/2194) relay callbacks, and diagnostic state names. NIP-9A is cited at revision [`8034a82`](https://github.com/nostr-protocol/nips/blob/8034a82bcd6ffa9cb31cbabd06ef520ed954cc16/9a.md) of that draft. How a gateway is built is out of scope. No new event kind is defined; registrations are not published to relays. Wire version is `1`.

## Terminology

- **Gateway**: holds VAPID keys and a Nostr key, reads events, filters them per user and sends Web Push.
- **Subscription**: one push endpoint registered for one user pubkey at one gateway. Accounts sharing a device endpoint have one subscription each. A browser origin holds one push subscription bound to one VAPID key, so a web app uses one gateway at a time.
- **Gateway identity**: the gateway's HTTPS origin (scheme, host, port). Metadata is served there and gateways are compared by origin.
- **Bridge**: a Web Push endpoint that forwards the still-encrypted body to a vendor push service (APNs, FCM) for a native app.
- **Attached relay**: a relay whose operator runs or trusts the gateway and grants it read access (see Relay read grant).
- **External relay**: any other relay. A gateway MUST NOT send NIP-42 `AUTH` to an external relay with its own key. Only a personal gateway may answer a challenge there, and only as its user (see Signing in as the user).
- **Personal gateway**: a gateway that serves one user, with `access` `closed`, and may hold that user's authority to sign in at relays.
- **Anonymously readable**: an event without a [NIP-70](70.md) `-` tag that the public could read from the relay it came from without authenticating.

## Discovery

A relay with an attached gateway SHOULD add `push_gateway` (gateway origin, HTTPS) to its [NIP-11](11.md) document. A relay that accepts NIP-9A `kind:30390` subscriptions advertises it as NIP-9A requires: the string `"9a"` in `supported_nips` (exactly this lowercase string; `"9A"` or the number `9` does not count). Clients detect NIP-9A only by that entry, so NIP-11 decoders MUST accept string entries in `supported_nips`.

```json
{"name": "relay.example.com", "supported_nips": [1, 11, 42, 65, "9a"], "push_gateway": "https://push.example.com"}
```

The gateway serves `GET <origin>/.well-known/nostr-push.json` (`application/json`, `Access-Control-Allow-Origin: *`):

```json
{
  "version": "1", "name": "Example Push Gateway", "api": "https://push.example.com/v1",
  "pubkey": "<hex gateway pubkey>", "vapid_public_key": "<base64url P-256 point>",
  "retiring_vapid_keys": [{"key": "<base64url>", "cutoff": 1767225600}],
  "watches_external": false, "accepts_nip9a": true,
  "attached_relays": ["wss://relay.example.com/"], "fallback_relays": [],
  "push_origins": [{"origin": "https://*.push.apple.com"}, {"origin": "https://bridge.example.org", "proof": true}],
  "access": "open", "payment_url": null,
  "limits": {"max_subscriptions_per_pubkey": 10, "max_expiry_seconds": 2592000, "max_extra_relays": 5, "max_payload_bytes": 2400,
             "max_mute_entries": 2000, "max_suppress_ids": 50, "max_body_bytes": 524288, "max_nip9a_relays": 10, "max_authors": 50},
  "preferences": {"categories": ["dm", "reply", "mention", "repost", "reaction"], "opt_in_categories": ["zap", "quote", "post"],
                  "from": ["all", "follows"], "mutes": ["pubkeys"], "private_mutes": false},
  "features": [], "contact": "mailto:admin@example.com"
}
```

- `version`: clients MUST NOT register with a gateway whose `version` they do not implement.
- `api`: base URL for the paths below. `pubkey`: NIP-44 recipient for private mutes.
- `vapid_public_key`: the `applicationServerKey` (65-byte uncompressed P-256 point) for new subscriptions. `retiring_vapid_keys`: keys still used for existing subscriptions until `cutoff`, not accepted for new ones.
- `watches_external`: the gateway opens REQs on relays chosen per user (the question that `refetch` allows is none of them). `accepts_nip9a`: it accepts NIP-9A callbacks, from at most `limits.max_nip9a_relays` relays for each subscription. `attached_relays`: relays it reads with the read grant. At least one event source MUST be offered. `fallback_relays`: extra relays watched when a subscription enables `fallback`. Of each relay list that a subscription enables (`nip65_read`, `dm_relays`) a gateway MAY watch only the first `limits.max_read_relays` relays, in the order of the list event; it reports the others as `not-covered`.
- `push_origins`: endpoint origins the gateway accepts; `https://*.<suffix>` matches any host ending in `.<suffix>` on the default port only. An exact entry wins over a wildcard, a longer suffix over a shorter. Absent means any origin the gateway's own checks allow. `"proof": true` marks a bridge whose endpoints require a `bridge_proof` (see Bridges). With the feature `bridges` the gateway also accepts bridges that no entry matches.
- `access`: `open`, `closed` (operator-approved pubkeys, else `403`) or `paid` (else `402`, see `payment_url`).
- `limits`, `preferences`, `features`: the implemented subset. Clients MUST NOT rely on anything unlisted. `features` values: `activation`, `suppress_all`, `blinded_proof` (takes version 2 of `bridge_proof`), `bridges` (accepts a bridge that is not in `push_origins`); for both see Bridges; `user_auth` (a personal gateway that may sign in to relays as its user). A client that offers a gateway with `user_auth` MUST say so before it registers there, for example "This server signs in to your relays as you." `max_body_bytes` SHOULD be at least 524288 (512 KiB).
- `preferences.opt_in_categories` (optional): categories that this gateway offers and that a client gets only by naming them. They stand apart from `preferences.categories` because a create without `categories` turns on what is listed there, and deployed clients offer their users what they know of it. `zap`, `quote` and `post` are offered here and MUST NOT be listed in `preferences.categories`. A gateway MUST NOT turn one on for a subscription whose client did not name it. A client MAY name one in the `categories` of its `preferences` where it is listed, and SHOULD do so only when the user has chosen it. Each of them is optional, and a client that meets a gateway without the field changes nothing.

A client MUST treat a relay as attached only if the origin of the relay's `push_gateway` equals the gateway's origin and that gateway's `attached_relays` lists the relay back (normalised). Clients MUST let users enter a gateway URL by hand (reduced to its origin), MUST ignore unknown fields, and SHOULD re-read metadata on start.

**Relay URLs** are compared after normalisation: lowercase scheme and host, IDNA to ASCII, default port removed, empty path becomes `/`, other paths and the query kept byte for byte, fragment dropped.

## Registration API

JSON over HTTPS, paths relative to `api`. Times are integer Unix seconds. `vapid_public_key`, `p256dh` and `auth` are unpadded base64url; gateways compare their decoded bytes. Bodies over `limits.max_body_bytes` get `413`; a client then retries the create without `lists` and sends each list alone through `POST /lists`.

**CORS.** Every route answers an unauthenticated `OPTIONS` with `2xx`, `Access-Control-Allow-Methods` listing that route's methods, and `Access-Control-Allow-Headers` listing `Authorization, Content-Type` explicitly. All responses carry `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers: Retry-After`.

| Operation | Method and path | Auth | Request body | Success |
| --- | --- | --- | --- | --- |
| Create | `POST /subscriptions` | NIP-98 | Create | `201` Settings + `token`; `200` the same if the signer already has this `endpoint` |
| List | `GET /subscriptions` | NIP-98 | none | `200 {"subscriptions": [Entry]}` |
| Read | `GET /subscriptions/<id>` | NIP-98 | none | `200` Settings |
| Change | `PATCH /subscriptions/<id>` | NIP-98 | `generation` + any of `preferences`, `private_mutes`, `relays`, `lists`, `label` (omitted: kept; `label` or `private_mutes` `null`: cleared) | `200` Settings |
| Update lists | `POST /subscriptions/<id>/lists` | Bearer | `{"lists": [event]}` | `204` |
| Set authors | `PUT /subscriptions/<id>/authors` (category `post`) | Bearer | `{"authors": [hex], "replies": bool?, "reposts": bool?}` | `204` |
| Renew | `POST /subscriptions/<id>/renew` | Bearer | `{}` or `{"expires_at": int}` | `200 {"expires_at": <granted>}` |
| Replace endpoint | `PUT /subscriptions/<id>/endpoint` | Bearer if same origin, else NIP-98 | `endpoint`, `keys`, `vapid_public_key`, `bridge_proof`? | `200 {"status": str, "expires_at": int}` |
| Activate | `POST /subscriptions/<id>/activate` | Bearer | `{"code": str}` | `204` (idempotent) |
| Test | `POST /subscriptions/<id>/test` | Bearer | none | `202` |
| Suppress | `POST /subscriptions/<id>/suppress` | Bearer | `{"ids": [hex]}` | `204` |
| Suppress all | `POST /suppress` (feature `suppress_all`) | NIP-98 | `{"ids": [hex]}` | `204` |
| Rotate token | `POST /subscriptions/<id>/token` | Bearer | none | `200 {"token": str}` |
| Delete | `DELETE /subscriptions/<id>` | Bearer or NIP-98 | none | `204`; a repeat gets `404`; both mean done |
| Diagnostics | `GET /subscriptions/<id>/relays` | Bearer or NIP-98 | none | `200` Diagnostics |

**NIP-98** (`Authorization: Nostr <base64 event>`), with these additions: `created_at` within 300 s of the gateway clock; a `payload` tag with the SHA-256 of the exact body whenever there is a body; a `d` tag with at least 64 random bits; `u` equal to the full URL including query; event ids are single-use. A gateway answers `404` for subscriptions not owned by the signer. On `401` a client re-signs once and MUST NOT loop.

**Bearer token** (`Authorization: Bearer <token>`): at least 128 random bits, valid only for its subscription; it cannot read or change preferences. (It can replace the list of authors for `post`, which no answer shows.) Each create (including a `200` re-create) and each rotation issues a new token and invalidates the previous one.

### Create

```json
{
  "endpoint": "https://push.example.net/send/abc123", "keys": {"p256dh": "<base64url>", "auth": "<base64url>"},
  "vapid_public_key": "<key the endpoint was subscribed with>", "label": "Phone", "expires_at": 1767225600, "create_id": "<base64url>",
  "preferences": {"categories": ["dm", "reply", "mention"], "from": {"reaction": "follows"},
                  "mutes": {"pubkeys": ["<hex>"]}, "public_mute_list": true},
  "private_mutes": "<NIP-44 payload, optional>",
  "relays": {"attached": true, "nip65_read": false, "dm_relays": false, "extra": [], "fallback": false,
             "nip9a": [{"url": "wss://relay.example.net/", "d": "<kind:30390 d tag>", "refetch": false}]},
  "lists": [{"id": "<hex>", "pubkey": "<user>", "created_at": 1764719000, "kind": 3, "tags": [], "content": "", "sig": "<hex>"}],
  "bridge_proof": {"pubkey": "<hex bridge key>", "expires_at": 1764806400, "sig": "<hex>"}
}
```

- Required: `endpoint`, `keys`, `vapid_public_key`, which MUST be a key the gateway accepts for new subscriptions. `bridge_proof` is required for a proof-required origin and for a bridge that no entry of `push_origins` matches; its version 2 has a fourth member, `blind`.
- `create_id` (optional): client-generated, at least 128 random bits, unpadded base64url. Stored from the first create and returned in Settings; a re-create does not change it.
- Arrays over `max_extra_relays`, `max_mute_entries`, `max_suppress_ids` or `max_authors` get `400 too_many`. More than `max_nip9a_relays` relays in `relays.nip9a` get `429 limit`; one relay twice there (after normalisation) gets `400 bad_request`. A category, `from` value or mute type not advertised in `preferences` gets `400 preference`. Before this check, a gateway MAY translate a sender filter from an earlier draft into equivalent current preferences.
- Defaults: a present `preferences` or `relays` object (in create or PATCH) replaces the stored one as a whole; members it omits take defaults. `categories`: all of the advertised `preferences.categories` except `dm`, and none of `opt_in_categories`; `from`: `"all"`; `mutes`: none; `public_mute_list`: `true`; `attached`: `true`; other sources off or empty; `label`: `null`; `expires_at`: the maximum.
- `lists`: complete signed event objects (NIP-01) by the user, of kinds `3`, `10000`, `10002`, `10050` (and `0` for zaps). The gateway verifies them (`400` on failure) and keeps the newest per kind.
- `refetch` is consent for one anonymous question by event id at that relay for each event it calls with: to fetch an event the callback left out, and to learn whether the public may read the event. Without it a push that comes from a callback carries neither `from` nor `preview` (see Payload), and a callback without the event notifies nobody. An attached relay is asked without this consent.

**Settings** (body of `201`, `200` re-create, Read and Change): `id` (base64url, 128+ random bits), `label`, `status`, `generation`, `create_id` (or `null`), `expires_at`, `vapid_public_key` (bound key), `endpoint_origin`, `preferences` and `relays` as stored with defaults filled in (each `nip9a` with its `d`), `callbacks` (object: relay URL → secret callback URL, one per `relays.nip9a`; form under NIP-9A usage), `unsupported` (array of source names not offered, `[]` if none: those requested, which are not stored, and those stored before the gateway stopped offering them), `has_private_mutes` (bool), `author_count` (int, only while `post` is on: how many people it names, never who), `lists` (`[{"kind", "id", "created_at"}]`). Create responses add `token`. Never keys, full endpoints or private mutes.

**Entry** (List): `{"id", "label", "endpoint_origin", "status", "generation", "expires_at", "created_at", "last_delivery_at": int|null}`. A `402`/`403` on List tells a client the account cannot register.

- `status`: `active`; `pending_activation` (the gateway sends one activation push carrying a `code`, which the client posts to `/activate`; `/test` resends it); or `gone` (the push service reported the endpoint gone; nothing is sent until `PUT /endpoint` or a re-create revives it). `gone` subscriptions do not count toward `max_subscriptions_per_pubkey`.
- `expires_at`: the granted lease, clamped to `max_expiry_seconds` and to a retiring key's `cutoff`. Before expiry the gateway sends one expiring push; at expiry it deletes the subscription.
- **Re-create.** If the signer already has a subscription with the same `endpoint`, the gateway answers `200` with the same `id`, a new token and the **stored** settings, updating only `keys` and `vapid_public_key`; `gone` becomes `active`. On a `200` the client MUST adopt the stored settings. A client that sends `create_id` MUST persist it before sending. It MAY PATCH differences automatically only if the returned `create_id` equals the one it sent **and** the returned `generation` is `1` (its own lost create, never edited since); if that PATCH gets `409`, it adopts the newer settings. In every other case it PATCHes only on an explicit user edit.
- **Generation** is `1` after create and counts settings changes only. A PATCH MUST carry `generation` = stored + 1, else `409 {"error":"generation","generation":<stored>}` and the client reads, merges and retries. Re-create, endpoint replacement, renew, bearer list updates and token rotation leave it unchanged.
- **Change.** Removing a relay from `relays.nip9a` revokes its callback; re-adding it issues a new one, returned in the Settings. Preferences are per subscription (per device).
- **Update lists** (bearer): same verification and newest-wins rule as `lists` in create; older events are ignored.
- **Set authors** (bearer) says whose new posts the category `post` is about, see Preferences. The body replaces the whole list: at most `limits.max_authors` pubkeys in lowercase hex, one that is named twice counts once, `[]` empties it. `replies` and `reposts` are `false` where they are missing. A bell in somebody's profile thus costs no signature. The gateway holds a list only while `post` is on: without it the answer is `400 preference`, and a PATCH that leaves `post` out of `categories` deletes the list. A client therefore turns `post` on first, and sends its list again after every create, a `200` included. It MUST NOT use this path where `opt_in_categories` does not have `post`: a gateway that does not know the path answers `404`, which says nothing about the subscription.
- **Replace endpoint**: for `pushsubscriptionchange`, VAPID rotation and reviving `gone`. Id, token, settings and callbacks are kept. Same origin means same scheme, host and port, or the same `push_origins` entry; a bearer request that changes origin gets `401 origin_change_requires_nip98`. If the subscription's pubkey already has another subscription with that endpoint, the gateway answers `409 {"error":"endpoint_exists","id":<other id>}` and changes nothing; the client deletes one of the two.
- **Renew** grants at most the clamped lease; `409 gone` for a `gone` subscription. Clients renew only the subscription the account currently uses at its selected gateway.
- **Suppress**: up to `max_suppress_ids` event ids that never notify this subscription (`/suppress`: all of the signer's). Clients send only the ids of their own self-addressed DM copies, and publish a copy only after `/suppress` has answered; after a failure they MAY publish anyway, accepting that the copy may alert other devices.
- **Test** sends one `test` push, or resends the activation push while `pending_activation`. Rate limited.
- **Delete** removes everything the gateway holds for the subscription; its callbacks answer `404` from then on.

Any call for an unknown, deleted or expired subscription returns `404`. Clients re-create a missing subscription only in the foreground and never after deleting it themselves.

### Bridges

**Delivery authentication.** A bridge issues each native handle for one gateway VAPID public key (RFC 8292 §4 restricted subscription). Before forwarding anything, it MUST reject a delivery whose VAPID `Authorization` is missing, invalid or signed by another key (`401` or `403`), and MUST answer `410` for a revoked handle only to a correctly authenticated delivery. Gateways MUST NOT treat `401`/`403` from a bridge as `gone`. Gateways SHOULD list bridge origins with `"proof": true`; pilot deployments MUST.

**Proof.** For an origin with `"proof": true`, create and endpoint replacement MUST carry `bridge_proof`, issued by the bridge to its app. Wire version `1` uses BIP-340 only. In version 1 of the proof `sig` is a BIP-340 signature by `pubkey` over the SHA-256 of the UTF-8 JSON array `["nostr-push-bridge-proof",1,<endpoint>,<vapid_public_key>,<recipient pubkey>,<p256dh>,<expires_at>]`, serialised like a NIP-01 event commitment (no whitespace, NIP-01 escaping). Canonical forms: `endpoint` is the request's string exactly; `vapid_public_key` and `p256dh` are the unpadded base64url re-encoding of the decoded bytes; `pubkey`, recipient and `sig` are lowercase hex; `expires_at` is an integer. Bridges SHOULD set `expires_at` at most 24 h after issuance. The gateway fetches `<bridge origin>/.well-known/nostr-push-bridge.json` (`{"pubkeys": ["<hex>"]}`) and accepts the proof only if `pubkey` is listed, the signature verifies, `endpoint` matches byte for byte, the key is the one bound to the subscription, the recipient is the subscription's pubkey, `p256dh` matches and `expires_at` is in the future. Otherwise `422 bridge_proof`; if the key document cannot be fetched, `503 bridge_unavailable` with `Retry-After`. The vendor envelope between a bridge and its app is private to them. GUIDE §3 has a test vector for each version.

**Blinded proof (version 2).** Version 1 tells the bridge which person has which phone, and nothing in its work needs that. In version 2 the array has `2` in its second place, and in the place of the recipient pubkey the lowercase hex SHA-256 of 64 bytes: `blind`, then the recipient pubkey. `blind` is 32 random bytes that the app draws anew for each proof. The app sends the bridge the hash only, never `blind` or the pubkey, and the bridge signs what it was given. To the gateway the app sends `bridge_proof` with the member `blind` (64 lowercase hex digits), and its presence makes the proof a version 2. The gateway computes the hash from `blind` and the subscription's pubkey; everything else is as in version 1. It has no use for `blind` after that and SHOULD NOT keep it. A gateway that takes version 2 advertises the feature `blinded_proof`, and MUST still take version 1. Apps SHOULD use version 2 wherever it is advertised.

**A bridge nobody listed.** An app cannot offer its users any gateway they like if each operator has to enter the app's bridge first. A gateway with the feature `bridges` therefore also accepts an endpoint that no entry of `push_origins` matches, on the default port, if the request carries a `bridge_proof` that holds as for an origin with `"proof": true`. The key document shows that the host asks for pushes: a gateway MUST NOT send any to such a host before it has read the document and checked the proof. The subscription starts as `pending_activation`. The gateway MAY refuse single hosts (`422 endpoint`) and MAY bound what waits for activation at one of them (`429 rate`). Without a `bridge_proof` an origin that no entry matches is refused as ever, `422 endpoint`. So an app can use its bridge where an entry of `push_origins` matches it, where `features` has `bridges`, or where there is no `push_origins`.

### Errors

Bodies are `{"error":"<code>","message":"<text>"}`. Clients branch on the codes below and otherwise on status alone.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `bad_request` | Malformed body, bad `expires_at`, unverifiable list event, wrong activation code |
| 400 | `preference` / `too_many` | Category, `from` value or mute type not advertised, or authors set while `post` is off / array over its limit |
| 400 | `vapid_key` | `vapid_public_key` unknown, or retiring on create |
| 401 | `auth` | NIP-98 missing, invalid, stale or replayed; MAY add `"time": <gateway unix time>` |
| 401 | `invalid_token` | Bearer token wrong, rotated or replaced by a re-create |
| 401 | `origin_change_requires_nip98` | Bearer endpoint replacement to another origin |
| 402 / 403 | `payment` / `closed` | `paid` without payment / `closed` and not approved |
| 404 | `not_found` | Unknown, deleted or expired id, or not the NIP-98 signer's |
| 409 | `generation` / `gone` | Stale `generation` (body carries the stored value) / renew of `gone` |
| 409 | `endpoint_exists` | `PUT /endpoint` onto an endpoint the pubkey already has under another `id` (body carries it) |
| 413 | `too_large` | Body over `max_body_bytes` |
| 422 | `endpoint` / `relay` / `bridge_proof` | Endpoint origin refused / relay URL refused / proof missing or invalid |
| 429 | `limit` | A count in `limits` reached (for example subscriptions per pubkey); retrying does not help |
| 429 | `rate` | Rate limited; `Retry-After` SHOULD be set |
| 503 | `bridge_unavailable` | Bridge key document unreachable; retry after `Retry-After` |

## Preferences

Events authored by the user never notify. Candidate events are addressed to the user by a `p` tag, except for `post`.

| Category | Events |
| --- | --- |
| `dm` | `kind:1059`, `kind:4` |
| `reply` | `kind:1`, `kind:1111` replying to the user |
| `mention` | `kind:1`, `kind:1111`, `kind:30023` tagging the user that is not a `reply` |
| `repost` | `kind:6`, `kind:16` |
| `reaction` | `kind:7` whose last `p` tag is the user |
| `zap` (opt-in) | `kind:9735` for a payment to the user that passes the checks under Zaps |
| `quote` (opt-in) | `kind:1`, `kind:1111`, `kind:30023` tagging the user that is not a `reply` and names one of the user's posts in a `q` tag |
| `post` (opt-in) | `kind:1`, `kind:30023` by somebody the client named; see Posts of chosen people |

Gateways classify `reply` versus `mention` with a deterministic rule of their own; results can differ between gateways. Gateways MUST NOT invent category names without listing them in `preferences.categories` or `preferences.opt_in_categories` (the payload value `test` is exempt). An event has one category for a user, whatever question brought it.

**Sender filter** `from`: one value for all categories, or a map from category to value (absent categories use `all`). Values: `all` (anyone not muted), `follows` (in the user's latest verified `kind:3`; nobody if the gateway has no `kind:3`). `followers` is reserved. An opt-in category can have an entry here; one for `post` has no effect. A category is turned off by leaving it out of `categories`, not with a sender filter. **`dm` takes no sender filter**: it is all or none, by including it in `categories` or not, because gift wraps hide the sender. Clients MUST obtain explicit consent before enabling `dm`, saying that DM notifications are generic, that the gateway receives the user's gift wraps (encrypted) and learns who receives DMs and when, and that the user's own sent DMs (self-addressed copies) can alert their other devices that are not suppressed.

**Zaps.** Anybody can publish a `kind:9735`, so a gateway notifies about one only if all of this holds ([NIP-57](57.md)), and drops one that it cannot check:

- The user's newest `kind:0` names a lightning address (`lud16`, or `lud06`), whose document has `allowsNostr` and a `nostrPubkey`, and that key signed the receipt.
- `description` holds a `kind:9734` whose id and signature verify and whose only `p` tag is the user.
- The invoice in `bolt11` has an amount and a description hash. The hash is the SHA-256 of `description`, and the amount is the one in the request's `amount` tag, if it has one.
- The request's `lnurl` tag, if it has one, names no address that is not in that `kind:0`. One key signs for everybody with an address at the same server, so without this a payment to somebody else there passes for one to the user. A tag that cannot be read counts as left out.

The sender is who signed the request, not the receipt: sender filter, mutes and the rule about the user's own events look at them. Each payment notifies once: another receipt for the same invoice does not. The document is loaded by the gateway itself, as an address that a stranger gave it, and kept, so that the address server does not learn from the request which payment it was for.

**Quotes.** Without `quote` in its `categories` a subscription gets such an event as a `mention`, as from a gateway that does not offer the category. The author of the quoted post is known from the `q` tag alone ([NIP-18](18.md): its fourth element, or the address), and like `reply` and `mention` the outcome can differ between gateways.

**Posts of chosen people.** `post` is the one category whose events are not addressed to the user. The people it is about come from a list of its own (Set authors) and never from `kind:3` or any other event. So:

- Answers (a `kind:1` with a parent by [NIP-10](10.md), any `kind:1111`) count only with `replies`, reposts (`kind:6`, `kind:16`) only with `reposts`. A post that also names the user is what it is by the other categories, if one of them lets it through; otherwise it is a `post`.
- `post` takes no sender filter, for the list is one. Mutes hold, also for somebody on the list. Nothing notifies that was posted before its author was named.
- The gateway asks for these posts by `authors`, at the subscription's attached relays, and at those of its other enabled relays (`nip65_read`, `extra`, `fallback`) that it is connected to anyway. It MUST NOT open a relay for `post`, nor look for the relays where these people write. It MUST ask without a sign-in, neither with the read grant nor as its user: only what the public may read notifies, and no relay is told by a user's own key whom they want to hear of. NIP-9A has no part in it: no `kind:30390` names these people, and a callback never leads to a `post`.
- The gateway MUST NOT log the list, and MUST NOT show it in any answer.
- A follow list is public, this one is not. Before a client turns `post` on it MUST say that the operator of the gateway learns whom the user wants to hear of, and that relays learn that somebody at this gateway does. At a personal gateway that somebody is the user.

**Mutes**: a notification is suppressed if the sender matches `mutes.pubkeys`, the public content matches `mutes.words` (NFKC, case-folded substring), a `t` tag matches `mutes.hashtags` (case-folded), or the own id, the conversation's root or the post answered matches `mutes.threads`. Only mute types listed in `preferences.mutes` apply. With `public_mute_list: true` the gateway also applies the matching public tags of the user's latest `kind:10000` (`p`, `word`, `e`, `t`), again only for advertised types. `private_mutes` (if advertised) is a NIP-44 payload to the gateway `pubkey` holding a JSON array of `kind:10000` tags; a gateway MAY apply only their `p` tags, whatever `mutes` lists, and clients MUST warn that the operator learns them.

## Payload

The decrypted Web Push body is UTF-8 JSON:

```json
{"v": 1, "to": "<hex recipient>", "sub": "<subscription id>", "id": "<hex event id>",
 "relay": "wss://relay.example.com/", "kind": 1, "category": "reply", "created_at": 1764719990,
 "from": "<hex sender pubkey>", "preview": "Thanks, that fixed it!"}
```

- `v`, `to`, `sub` are always present. `to` is the registered user, also in a `post`, whose event does not name them. Event notifications carry `id`, `kind`, `category` and the hint `relay`; `created_at` is optional (omitted for `dm`).
- `from`, `preview` (plain text, at most 280 code points; of notes without `content-warning`, and of a zap the request's `content`) and `amount` (the invoice's, in whole sats, rounded down; `zap` only) MAY be present only if the event is anonymously readable. Never for `dm`, never for an event with a NIP-70 `-` tag, and never when readability is unknown. In a `zap`, `from` is who signed the request.
- Wake-only: `{"v":1,"to","sub","wake":true}`, optionally with `"count":<n>` for a coalesced burst. Control pushes: `{"v":1,"to","sub","activation":"<code>"}`, `{"v":1,"to","sub","expiring":<expires_at>}`, and test `{"v":1,"to","sub","category":"test"}` (no `id`).
- **Type.** Clients determine the type in this order: `activation` present; `expiring` present; `wake` true; `category` is `test`; otherwise an event notification, which MUST carry `id` (without it: generic text and a sync). An unknown `category` is shown generically with a sync.
- The padded plaintext MUST NOT exceed `limits.max_payload_bytes` (RECOMMENDED 2400, which fits APNs and FCM envelopes through a bridge). A larger payload is sent as wake-only. If a push service or bridge answers `413`, the gateway retries once as wake-only.

Client rules:

- Clients MUST ignore unknown payload fields. An unknown `v` gets a generic notification and a sync.
- **Routing.** The gateway is the one the receiving endpoint is registered with, never a payload field. Before showing anything but generic text or using a token, the client MUST find a local record with that gateway, id `sub` and account `to`. Without a match it shows a generic notification and uses no token; if the match is a subscription the client has retired, it deletes it with that record's token.
- **Event notifications.** Clients MAY show `from` and `preview` in the OS notification as received. Before rendering anything in the app or acting on a notification, clients MUST fetch the event by `id` from relays the user approved (`relay` is only a hint), verify id, signature, a `p` tag for `to`, and that its kind belongs to `category` (`reply`, `mention` and `quote` count as one class), and use only the fetched event. For a `post` they check, in place of the `p` tag, that its author is one they named. If the fetch or a check fails, they show generic text and sync notifications for `to`.
- **Control pushes** are not fetched. Activation: post the code to `/activate` with the subscription's token; a code that arrives before the create response is kept with its `sub` and `to` and posted once create returns that id. Expiring: renew if `sub` is the account's current subscription. Wake-only: sync notifications for `to`. Test: generic text.
- Every push MUST produce a visible notification (iOS revokes subscriptions otherwise), including wake-only, activation, expiring and test pushes; `preview` is rendered as text, never HTML. The same event can arrive twice. Where the client sets the OS notification tag (web), it MUST derive it from gateway origin, `sub`, `to` and event `id` (control pushes: the push type instead of `id`), so one event addressed to two accounts on one device gives two notifications. Where the platform assigns the identifier (native APNs behind a blind bridge), the system identifier is used and `sub` and `to` are kept with the notification for tap routing.

## NIP-9A usage

A relay that implements NIP-9A pushes matching events to a callback URL, including AUTH-gated events the gateway cannot read itself. The gateway issues **one secret callback URL per subscription per relay** (`callbacks` in Settings). A callback URL MUST be `https` with no query and no fragment (the secret is in the path), so the relay's `?challenge=<c>` append is unambiguous; the query parameter name `challenge` is reserved for that verification request. The client signs one `kind:30390` per relay with the user's key and publishes it only to that relay, only if its NIP-11 `supported_nips` contains `"9a"`. The callback URL is the only authenticator of a callback `POST`, so the event is secret. NIP-9A (`8034a82`) states: "Relays MUST serve `kind 30390` events only to their author." A client cannot test that, so clients MUST publish `kind:30390` only to relays advertising `"9a"`, never to other relays, and MUST NOT publish it to a relay known to serve it to others:

```json
{"kind": 30390, "content": "", "created_at": 1764720000, "tags": [
  ["d", "<random, fresh per subscription and relay>"], ["relay", "wss://relay.example.net/"],
  ["filter", "{\"kinds\":[1059,4],\"#p\":[\"<user>\"]}"],
  ["filter", "{\"kinds\":[1,1111,6,16,7,30023],\"#p\":[\"<user>\"]}"],
  ["ignore_self"], ["include_event"], ["callback", "https://push.example.com/v1/9a/<secret>"]]}
```

- Tags used: `d`, `relay`, `filter` (one per group of enabled categories, `#p` = user), `ignore_self` (SHOULD), `include_event`, `callback`. Follows, mutes, sender filters and the people named for `post` stay on the gateway and MUST NOT become `authors` or `ignore`.
- `include_event` MUST be present when any filter covers `kind:1059` or `kind:4` or when the relay requires AUTH to read the filtered events, and SHOULD be present always.
- The `d` is stored in `relays.nip9a[].d` and is never reused for another callback, subscription or gateway.
- When the enabled categories change, the client that made the PATCH MUST republish each affected `kind:30390` at the same `d`, with the same callback, the new filters and a `created_at` greater than the previous version's. The gateway applies stored preferences to every callback event, so narrowing is safe at once.
- **Acceptance.** A relay covers a filter group (`public`, `dm`) only if the `kind:30390` revision it accepted (`OK true`) contains that group's filter, with the kinds of every category enabled now (`post` has none here), **and** its diagnostics `callback` state is `callback-verified` (the relay fetched the challenge). The gateway cannot see which revision a relay holds, so clients MUST apply this rule to `callback-verified` relays and show newly enabled groups as pending on a relay until it accepts the revision containing them. A category turned off leaves the group covered. Otherwise the client shows the relay as not covered with the relay's message.
- A gateway that accepts a challenge answers `GET <callback>?challenge=<c>` with `200` and a `text/plain` body that is exactly `c` percent-decoded per RFC 3986 (`+` is not a space), with nothing appended. A gateway MAY refuse a challenge (empty, malformed, or over a local size limit) with a non-2xx status; verification then fails and a conforming relay rejects the subscription. To `POST <callback>` it answers `200` when it has accepted the delivery, so the relay MUST NOT retry it; this includes deliveries for a `gone` subscription, which the gateway drops. One it has accepted for a subscription in `pending_activation` it judges after the activation, or reports as a `gap`. `404` means the callback is retired for good (revoked by a PATCH, or its subscription deleted or expired); the relay SHOULD delete the `kind:30390` and stop. Other statuses are temporary. A gateway that has stopped accepting callbacks (`accepts_nip9a: false`) keeps those it issued and answers them with `503`, so that no relay deletes a registration that may be wanted again. Callback events, inline or refetched, are verified (id, hash, signature, recipient) and filtered exactly like events the gateway reads itself.

Data reaches a gateway in one hop: from the relay, or from the relay's own NIP-9A sender. Gateways MUST NOT accept events forwarded by other gateways.

## Diagnostics

`GET /subscriptions/<id>/relays` returns:

```json
{"readiness": {"public": "ok", "dm": "degraded"}, "missing_lists": [10050], "gap": {"from": 1764600000, "until": 1764603600},
 "relays": [{"url": "wss://relay.example.com/", "sources": ["attached"], "state": {"public": "caught-up", "dm": "quiet"}, "message": null},
  {"url": "wss://relay.example.net/", "sources": ["nip9a"], "state": {"callback": "callback-verified"}, "message": null},
  {"url": "wss://dm.example.org/", "sources": ["dm_relays"], "state": {"dm": "auth-required"}, "message": "auth-required: sign in"}]}
```

Each relay entry has a `state` object with one value per filter group the relay serves for this subscription: `public` (non-DM REQ), `dm` (DM REQ), `callback` (NIP-9A). `sources` values: `attached`, `nip65_read`, `dm_relays`, `extra`, `fallback`, `nip9a`. `message` says why a state is what it is: the relay's own text if it gave one, otherwise the gateway's, and always the gateway's with `callback-degraded` and `not-covered`. The two look alike, so clients SHOULD NOT show it as the relay's words. `missing_lists` names list kinds the gateway needs but has not seen (`0` for `zap`). `gap` is the latest window the gateway could not cover, or `null`. While a gateway does not accept callbacks, it lists no relay for them; their addresses stay valid.

While `post` is on, `state` and `readiness` have a third member, `post`, with the states and values of `public`; that category then counts for `post` and not for `public`. A relay that is not asked for these posts because the gateway is not connected to it is `not-covered` there. Without `post` neither has the member.

| State | Groups | Meaning |
| --- | --- | --- |
| `disconnected` | public, dm | No open connection |
| `caught-up` | public, dm | `EOSE` received, live; for `dm` only once a DM event was delivered on this connection |
| `quiet` | dm | Connection authenticated with the read grant, or as the user by a personal gateway, `EOSE` received, no DM yet; covered |
| `unverified` | dm | Unauthenticated, no `AUTH` challenge, `EOSE` but no DM yet; coverage unknown |
| `auth-required` | public, dm | The relay answered the REQ with `CLOSED` prefixed `auth-required:`, or sent an `AUTH` challenge that the gateway left unanswered or that failed, and has delivered no event of the group since. A public REQ that reached `EOSE` was answered without a sign-in: a challenge alone does not make it `auth-required`. Also a relay outside the gateway's own whose NIP-11 `limitation` has `auth_required` or `payment_required`, which the gateway therefore did not ask. A personal gateway that could not sign in as its user says in `message` why, for example "your signer did not answer" |
| `rejected` | public, dm | The relay refused the connection or the REQ for another reason than a missing sign-in, or its address may not be opened; not covered |
| `not-covered` | public, dm | In the user's lists but covered by no source of this gateway, beyond what it can watch, or left alone by it for the time being; `message` then says why |
| `callback-pending` | callback | Callback issued, challenge not yet fetched |
| `callback-verified` | callback | Relay fetched the challenge |
| `callback-degraded` | callback | Callbacks arrive but events are missing, invalid or unverifiable; ends with the next event that is in order |

A group is covered by `caught-up`, by `quiet` (dm), or by a `callback-verified` relay (subject to Acceptance). `readiness` has one value each for `public` and `dm`: `ok` (every relay the group's enabled sources include is covered, no relay of the group is `not-covered`, no list the group needs is in `missing_lists` (a subscription whose only sources are `attached` and `nip9a` needs no lists, and its readiness is computed over those relays only), and `gap` is `null`), `degraded` (at least one relay covers the group but a condition of `ok` fails), `none` (the group is enabled and no relay covers it), `off` (all categories of the group are disabled). For a subscription with external sources enabled, a gateway MUST NOT report `ok` while a relay in the user's lists for an enabled group is `not-covered`; for one without them, relays of the user's lists that no enabled source covers are ignored for readiness. Gateways MUST report the states above that apply to their sources; other states are extensions. Clients treat an unknown or absent state as not covered.

## Relay read grant

An attached relay gives its gateway a read grant, a private interface between a relay and its own gateway; only its effects are fixed here. On a connection authenticated (NIP-42) as the gateway `pubkey`, the relay returns AUTH-gated events addressed to the gateway's registered users that it would serve to those users, and answers whether a given event is readable by a given user or by the public. The gateway notifies a user only about events the relay says that user may read (denying when unsure), and treats an event as anonymously readable only if the relay says the public may read it.

## Signing in as the user

Most relays give a gift wrap only to its recipient, after a NIP-42 sign-in, and some give nothing at all without one. Without a read grant or a callback nobody but the user can read there. A **personal gateway** MAY answer the `AUTH` challenge of an external relay **as the user it serves**, with a signer ([NIP-46](46.md)) or a key that the user gave it for this:

- It MUST NOT answer with its own key, and MUST NOT sign in for anybody but the one user it serves.
- It MUST sign in only at relays of sources which that user's subscription enables and which name a relay of the user (`nip65_read`, `dm_relays`, `extra`): never at a `fallback` relay that none of these names, a discovery relay, a relay that only calls back (`nip9a`), or an address that a redirect or another relay led to.
- It MUST use what it reads on such a connection for that user alone, and MUST NOT use the connection to ask for anybody else.
- It MUST ask the signer for nothing but `kind:22242`, and MUST check the answer before it sends it: the user's `pubkey`, id and signature, the kind, empty `content`, a `created_at` close to now, and exactly two tags, `relay` with the URL it connected to and `challenge` with the challenge open on that connection. A challenge that names another relay is signed for the relay it came from.
- With a remote signer it asks for the permission `sign_event:22242` and for no other, and MUST NOT use what a signer allows beyond that. It MUST NOT sign in unless `get_public_key` names the user it serves, MUST drop answers that another key signed, and MUST treat the signer's relays as addresses that a stranger gave it.
- The user can end it at any time, at the gateway or at the signer. Ended at the gateway, it MUST close at once what it opened as the user. Ended at the signer, there are no new sign-ins, and those that stand last as long as their connections.
- Whose gateway it is concerns nobody else. What it answers to somebody who has not shown to be its user, the metadata, pages and errors included, MUST NOT name that user, and a request that another key signed gets `403 closed`, whatever it asks for.

A connection that is signed in this way counts in Diagnostics as one with the read grant. What arrives on it was readable for the user, which does not make it anonymously readable: `from` and `preview` stay out unless the public may read the event too.

## Security and privacy

| Party | Sees |
| --- | --- |
| Relay | Which pubkeys the gateway watches; with `post` also whose posts somebody at this gateway wants to hear of, not who does (at a personal gateway it is the user); with NIP-9A, the user's `kind:30390` (callback URL, enabled categories), which NIP-9A requires it to serve to nobody but the user |
| Gateway | Registered pubkeys, endpoints, labels, preferences, relay sets, every matching event (including gift wraps, encrypted) and delivery time; private mutes if shared; **with `post`, whom the user wants to hear of**, which no public list says; DM send timing if `/suppress` is used; links between accounts sharing an endpoint |
| Whoever holds the machine of a personal gateway | All of the above for one user, and what the user's relays give to nobody else: who gets messages and when, and what is posted where only members read. Gift wraps stay closed. With the way to a signer: may sign in to relays as the user until the user ends it. **With the user's secret key: is the user, for ever** |
| Relays of a remote signer | That a personal gateway's key for this signer asks it something, when, and from which address; not what |
| Server of a user's lightning address (`zap`) | That this gateway has a user with this address, when it loads the document |
| Push service / bridge | Endpoint, timing, padded size, `TTL`/`Urgency`; never plaintext. A bridge also knows the phone and the gateway's key; the recipient pubkey only if it issues version 1 of `bridge_proof` |
| Other users | Nothing |

**Whoever runs a gateway and a bridge can join their two tables by the handle, and then knows which person has which phone. Run them apart, and say it to users.** A blinded proof does not change this: it keeps the person from a bridge that somebody else runs.

**No traffic outside enabled sources.** A gateway MUST NOT open REQs, fetch events or query lists concerning a user on any relay outside that subscription's enabled sources (the user's write relays and discovery relays included); the question a client allowed with `refetch`, which names an event and not the user and goes to the relay that called, is one exception; the talk of a personal gateway with its user's remote signer, at the relays of that signer, is the other, and MUST NOT ask for anything else there. A subscription with only `attached` and `nip9a` sources therefore causes no external queries about the user. With `zap` a gateway loads the document of the user's lightning address, which is no relay.

Gateways and bridges MUST NOT log event content, previews, push payloads, private mutes, the people named for `post`, tokens, callback URLs, `blind` values, full endpoints, or anything a personal gateway signs in with (keys, a signer's address and secret, challenges). The gateway operator is trusted for metadata and for OS notification text; clients MUST verify fetched events before any in-app use. A read grant lets the gateway see AUTH-gated events addressed to users who registered; relays MUST disclose it in their terms and in the NIP-11 `description` (the `push_gateway` field and the `attached_relays` back-link are its machine-readable form). A leaked token lets its holder renew, test, suppress, delete, read diagnostics, submit genuine signed lists, replace the list of authors for `post`, or move delivery to another endpoint at the same push origin, but not read that list, nor read or change preferences; clients rotate it on suspicion.
