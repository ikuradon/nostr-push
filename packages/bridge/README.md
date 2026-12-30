# @nostr-push/bridge

A phone cannot receive Web Push. This bridge takes the push of a [NIP-WP](../../spec/NIP-WP.md)
gateway and hands it to Apple **unopened**: it holds no key to the encrypted body, only the app's
Notification Service Extension (NSE) does. See [GUIDE §3](../../spec/GUIDE.md).

It belongs to **whoever publishes the app**, never to a gateway: only the publisher has Apple's keys.
One instance serves one app, and every gateway its users choose.

```sh
cp packages/bridge/.env.example .env   # fill in keys; never commit them
pnpm --filter @nostr-push/bridge... build
node --env-file=.env packages/bridge/dist/main.js
```

`.env.example` lists every setting. **What Apple needs from you** says where the keys come from,
**Running it** how to run the image, and **Trying it without a key of Apple's** how to do without.

- **Apple's keys.** The newer ones work for the sandbox or for production, not for both: set
  `APNS_SANDBOX_KEY_ID` and `APNS_SANDBOX_KEY_PATH`, `APNS_PRODUCTION_KEY_ID` and
  `APNS_PRODUCTION_KEY_PATH`; or `APNS_KEY_ID` and `APNS_PRIVATE_KEY_PATH` for an older one that
  does both. Without a key for an environment, a
  registration there gets `400 environment_unavailable`. The files are read once at the start;
  one that every user of the machine can read is refused.
- **Behind a reverse proxy** set `TRUST_PROXY=1`, or all phones share one address and its limit (the
  log says so once), and turn the proxy's access log off (see **Running it**).

## What Apple needs from you

1. **A paid membership** in the Apple Developer Program. A free team cannot sign an app that
   receives pushes.
2. **The app's bundle id**, with the capability Push Notifications (Xcode: Signing & Capabilities).
   It is `APNS_TOPIC`. Xcode sets the entitlement `aps-environment` from the profile the app is
   signed with: `development` for what you run from Xcode, whose device tokens belong to the
   sandbox, `production` for TestFlight and the App Store. The app has to name the right one when it
   registers (`environment`), so let it look at the entitlement, not at Debug or Release.
3. **Two keys.** In Certificates, Identifiers & Profiles, under Keys, add one, tick Apple Push
   Notifications service, and choose its environment under Configure: one key for the sandbox, one
   for production. Topic Specific with your bundle id is the narrower kind; it cannot send to
   another app of the team. This takes the Account Holder or an Admin. **A key is downloaded once**:
   keep the `.p8` files where you keep passwords. The ten characters of the Key ID are
   `APNS_SANDBOX_KEY_ID` and `APNS_PRODUCTION_KEY_ID`, those of the team `APNS_TEAM_ID`.

### The first push on a phone

A simulator will not do: it starts no extension.

1. Start the bridge with the sandbox key. `/healthz` says `"sandbox":true`.
2. The gateway has to take the bridge. One whose `features` name `bridges` does so by itself, if the
   bridge is on the default port (443). At any other its operator adds
   `{"origin":"https://bridge.example.org","proof":true}` to `PUSH_ORIGINS`.
3. Run the app from Xcode on the phone, allow notifications, and register. The bridge logs
   `handle issued`, and `handle verified` once the code came back.
   - `code` with `status` 502 instead: Apple refuses the bridge, and `reason` says why.
     `InvalidProviderToken`: key id, key file and team do not belong together.
     `BadEnvironmentKeyIdInToken`: the key is for the other environment. `TopicDisallowed`,
     `DeviceTokenNotForTopic`: `APNS_TOPIC` or the key is for another app.
   - `code` with `BadDeviceToken`: the device token is of the other environment.
   - Nothing after `handle issued`: iOS holds the background push back. Low Power Mode and
     background refresh turned off do that. Leave the app open and ask again; three an hour go out.
   A gateway where nobody listed the bridge answers `pending_activation`, and the first push is its
   activation: the app sends the code in it to `/activate` before anything else comes.
4. Ask the gateway for a test push (`POST /subscriptions/<id>/test`). The bridge logs `delivery` with
   `status` 201: Apple has it.
5. The phone shows what the extension wrote. "New notification" means that the push arrived and the
   extension did not get to change it: it crashed, took too long, or has no key that opens it.
6. Do the same with a TestFlight build and the production key before you publish.

## Running it

The image is built from the repository root. It runs as the user `node` (uid 1000) without any
rights, and writes to `/data` only:

```sh
docker build -f packages/bridge/Dockerfile -t nostr-push-bridge .
docker run -d --name bridge --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --env-file bridge.env -v nostr-push-bridge:/data -v ./keys:/keys:ro \
  -p 127.0.0.1:8081:8081 nostr-push-bridge
```

An env file made from `.env.example` must leave `DB_PATH` out here. The key files are mounted, never
built in: they belong to uid 1000 and to nobody else (`chown 1000`, `chmod 400`). As a secret of
Swarm give it `uid: "1000"` and `mode: 0400`; in Kubernetes `defaultMode: 0440` with `fsGroup: 1000`.

- **The proxy in front** passes on `/.well-known/nostr-push-bridge.json` and `/v1/`, and nothing
  else. **Turn its access log off**: the path holds the handle, and the client is the phone, or the
  gateway that serves it. nginx writes one unless it is told otherwise, and names address and path in
  its error log as well when the bridge is away:

  ```nginx
  location /v1/ {
    proxy_pass http://127.0.0.1:8081;
    proxy_set_header X-Forwarded-For $remote_addr;
    access_log off;
    error_log /var/log/nginx/bridge.log crit;
  }
  ```

- **`/healthz`** is `200` while the bridge can do its work, else `503`:
  `{"ok":true,"database":true,"keys":{"production":true,"sandbox":false}}`. `database`: the table
  can be written. `keys`: the environments with a key; one is enough. It does not ask Apple. The
  image's health check calls it.
- **`/metrics`** (Prometheus) counts, and names no handle, device token, key or address. On a small
  bridge it still shows when a push came: keep it inside, or set `METRICS_TOKEN`.

  | Metric | Look at |
  | --- | --- |
  | `nostr_push_bridge_apns_answers_total{env,push,status,reason}` | `status="403"`: Apple refuses the bridge, and nothing arrives until you mend it. `status="none"`: Apple did not answer. `push` is `alert` for what gateways send, `background` for codes |
  | `nostr_push_bridge_http_requests_total{route,method,status}` | `429` at `/v1/handles`: a limit is too tight, or somebody tries |
  | `nostr_push_bridge_handles{env,state}` | `confirmed`, `unconfirmed`, and `over` (answers `410` until it goes) |

- **The log** is a line of JSON for each thing worth knowing, with a status, Apple's reason and the
  milliseconds. An `error` is for you. It carries no bodies, device tokens, secrets, pubkeys, client
  addresses or handles; a handle stands there as a hash with `LOG_SALT`, and without one the salt is
  new at each start.
- **An update**: build the new image, copy the database (below), stop the old container and start
  the new one. Nothing is lost meanwhile: gateways that get no answer send again. The limits begin
  anew. A new version may change the table when it opens it, and an older one then refuses the file:
  the copy is the way back.
- **Backup.** Three things: the database, Apple's keys, and `BRIDGE_SECRET_KEY`. Copy the database
  while the bridge runs, to a file that does not exist yet:

  ```sh
  docker exec bridge node -e 'process.umask(0o077); new (require("node:sqlite").DatabaseSync)("/data/bridge.sqlite").exec("VACUUM INTO \x27/data/backup.sqlite\x27")'
  ```

  A copy keeps the device tokens the bridge has long removed. So keep few, encrypted, and not beside
  Apple's keys. To restore one, stop the bridge, put it in the place of `bridge.sqlite`, remove
  `-wal` and `-shm`, and let the file belong to uid 1000.
- **When the table is lost**, no push arrives until the user starts the app again: there it gives
  its device token, gets `401`, and registers anew. No gateway ends a subscription because of it. With
  an old copy the same holds for the phones that came after it.
- **When a key is lost or gets out.** One of Apple's: revoke it there, make another, restart.
  `BRIDGE_SECRET_KEY`: set a new one. Proofs last ten minutes, so nothing that exists hangs on the old
  one. `BRIDGE_PREVIOUS_PUBKEYS` is for a change without haste: list the new pubkey there five
  minutes before the change and the old one after it, never one whose key got out.

## Trying it without a key of Apple's

```sh
pnpm --filter @nostr-push/bridge apple
```

starts a made-up Apple on your machine (`--port`, 8082 by default; `--topic` for the app's bundle id).
It makes a throwaway key and prints the settings a bridge needs to push there instead of to Apple:
put them into `.env`, with `BRIDGE_ORIGIN=http://127.0.0.1:8081` and a `BRIDGE_SECRET_KEY`
(`openssl rand -hex 32`), and start the bridge.

It speaks APNs' provider API over HTTP/2 without TLS. It refuses what Apple refuses (the provider
token, the topic, the headers, a payload over 4096 bytes), and shows each push as a line of JSON: the
code for `verify` stands in `np_challenge`. Type an answer to get it for the next push, for example
`410 Unregistered`, `429 TooManyRequests 40`, `silence`, or `cut` for a connection that ends in the
middle.

No phone gets anything this way. `xcrun simctl push` can show such a payload in a simulator, but only
the words for when the extension does not run: the simulator starts no extensions.

To test an app or its extension without any server, use the files in
[`fixtures/native`](../../fixtures/native/README.md): one push of each type with the keys that open
it, and every document, answer and error the app meets.

## What protects it

Anybody can ask for a handle. There is no password in the app, because every copy would carry it
(`APP_AUTH_TOKEN` can still set one). What protects phones, and your standing with Apple:

- **A handle counts only after the phone answered.** The bridge sends a background push with a
  one-time code to the device token; the app sends the code back within ten minutes (five tries).
  Until then nothing is forwarded and no proof is signed.
- **Limits**, all of them settings (`LIMIT_…`); beyond them `429` with `Retry-After`:

  | For | Limit |
  | --- | --- |
  | each client address (IPv6: a `/64`) | 20 handles or new device tokens an hour |
  | each device token | 3 codes an hour, 10 confirmed handles |
  | the whole bridge | 60 codes a minute |

  They are kept in memory, but for the handles. A code that Apple did not take, because it was away
  or refused the bridge, does not count for the phone or its address, so an app may ask again as
  `Retry-After` says. Only device tokens that Apple refuses count for the address that brings them.

  Mobile networks put many phones behind one IPv4 address: raise the first one when the log often
  says `registration refused` with `address`. Three codes an hour also mean that a phone at a fourth
  gateway waits for its handle there; iOS would drop more background pushes anyway.
- **Strangers learn nothing.** A delivery without the right key gets the same `401` whether or not the
  handle exists. Whoever asks for a code to a device token that others have used up is told the
  usual, and no push goes out.

App Attest would add that only the real app can ask; the place for it is `issueHandle` in
`src/bridge.ts`.

## API

| Who | Request | Auth | Result |
| --- | --- | --- | --- |
| anyone | `GET /.well-known/nostr-push-bridge.json` | none (CORS `*`) | `{"pubkeys": [...]}` |
| app | `POST /v1/handles` `{environment?, device_token, vapid_public_key}` | none | `201 {handle, handle_secret, endpoint, vapid_public_key, verification: "pending"}`; a challenge push goes to `device_token` |
| app | `POST /v1/handles/<handle>/verify` `{code, recipient_hash?, p256dh?}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof?}`; `403 challenge` for a wrong, used or expired code; `429 limit` if the device token has its ten handles: revoke one and send the same code again |
| app | `POST /v1/handles/<handle>/proof` `{recipient_hash, p256dh}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof}`; `409 unverified` before `verify`, and when the phone was called gone |
| app, at each start | `PUT /v1/handles/<handle>/token` `{device_token}` | `Bearer handle_secret` | `200 {verification: "verified"}` if it is the one the handle has; else `202 {verification: "pending"}`, and a challenge push goes to the new token. `401` or `410`: the handle is no more, ask for a new one |
| app | `DELETE /v1/handles/<handle>` | `Bearer handle_secret` | `204` (handle revoked) |
| gateway | `POST /v1/apns/<production\|sandbox>/<handle>` (RFC 8030) | VAPID | see below |

- A handle is issued for **one gateway VAPID public key** (an RFC 8292 §4 restricted
  subscription). An app that uses several gateways gets one handle per gateway.
- **The code** comes as a background push (`apns-push-type: background`,
  `{"aps":{"content-available":1},"np_challenge":"<code>"}`, nothing shown). The app reads
  `np_challenge` in `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)` and posts
  it to `verify`. The push does not say which handle it is for, so register at one gateway after
  the other. A changed device token is held pending, while deliveries keep going to the confirmed
  one. **The code may not come**: iOS delays or drops background pushes. Then ask again at the
  next start, with a new handle or the `PUT …/token`. A device token that Apple refuses gets
  `400 device_token`, and no handle is kept.
- **The proof does not need to say who it is for.** `bridge_proof` signs
  `["nostr-push-bridge-proof",2,endpoint,vapid_public_key,recipient_hash,p256dh,expires_at]` with
  BIP-340 (`PROOF_TTL_SECONDS`, default 10 minutes). For each proof the app draws 32 new random
  bytes, `blind`, and sends the bridge
  `recipient_hash`, the lowercase hex SHA-256 of `blind` and the account's pubkey (64 bytes). To the
  gateway's create or `PUT /endpoint` it passes `endpoint` and `bridge_proof`, to which it adds
  `"blind": "<hex>"`. **It never sends `blind` or the pubkey here.** A gateway takes such a proof if
  its `features` name `blinded_proof`. For any other the app sends `recipient`, the pubkey itself, in
  place of `recipient_hash`: version 1, which tells the bridge whose phone it is. Several accounts
  on one device share the handle and get one proof each.

## Delivery

In this order, so nothing about a handle is disclosed and nothing is forwarded to an
unauthenticated sender. Steps 1 and 2 run on the headers before the body is read, so an
unauthenticated oversized request also gets `401`, never `413`. The others use the handle as read
again after the body arrived, so a revocation or a verified token change that completed meanwhile
applies to the delivery:

1. VAPID `Authorization` missing, malformed, badly signed, wrong `aud` or expired → `401`.
2. No such handle, not confirmed, of the other environment, or bound to another key than the
   VAPID `k` → the same `401`.
3. A handle that is over (see below) → `410`.
4. `Content-Encoding` other than `aes128gcm` → `415`; missing `TTL` or bad `Urgency` → `400`.
5. Envelope over the APNs limit (4096 bytes) → `413` without forwarding.
6. Forward to APNs: `apns-push-type: alert`, `apns-topic`, `apns-expiration` = now + TTL (`0`
   for TTL 0), `apns-priority` 10 for `Urgency: high` else 5, and the envelope
   `{"aps":{"alert":{…},"mutable-content":1},"wp":"<base64 body>"}`.

There is no queue here: what Apple did not take, the gateway sends again.

| APNs | Bridge answers |
| --- | --- |
| `200` | `201` with `Location` |
| `410`, `400 BadDeviceToken` | `410`; but `503` if the handle has another device token meanwhile, or if the app gave this one after the time Apple names |
| other `400` (`DeviceTokenNotForTopic`, …), `403`, `404`, `405` | `502`: something is set up wrong here. The log has an `error` line with Apple's reason |
| `413` | `413` |
| `429 TooManyRequests` (one device token) | `429` with `Retry-After`, remembered for that handle only |
| `429 TooManyProviderTokenUpdates`, `400 IdleTimeout`, `5xx`, unreachable, no answer in 10 seconds | `503` with `Retry-After` |

**The words iOS shows when the NSE does not get to run** come from `ALERT_TITLE` and `ALERT_BODY`
("Nostr", "New notification"). They are sent as text and as keys (`title-loc-key`, `loc-key`), so the
app translates them by having these words in its strings; `ALERT_TITLE_KEY` and `ALERT_BODY_KEY`
set other keys. There is no category, name or sender in the envelope: the bridge knows none. Sound
and grouping are the NSE's to add.

## Notification Service Extension notes

The app must show something for every push: iOS shows the words above if the NSE fails or
times out (about 30 seconds).

- **Keys.** Generate the P-256 key pair and the 16-byte auth secret on the device
  (`P256.KeyAgreement.PrivateKey()`, `SecRandomCopyBytes`), store them in a Keychain access
  group shared by the app and the NSE, and send the public key (`p256dh`, unpadded base64url
  of the 65-byte X9.63 representation) and `auth` to the gateway.
- **Decrypt** `wp` (RFC 8291 `aes128gcm`): parse the header (salt 16 bytes, record size 4,
  key id length 1, sender public key 65); `ecdh = deviceKey.sharedSecretFromKeyAgreement(with:
  senderKey)`; `ikm = HKDF-SHA256(salt: auth, ikm: ecdh, info: "WebPush: info\0" || ua_public
  || as_public, 32)`; `cek = HKDF(salt, ikm, "Content-Encoding: aes128gcm\0", 16)`; `nonce =
  HKDF(salt, ikm, "Content-Encoding: nonce\0", 12)`; AES-GCM open; strip the padding (trailing
  zeros, then the `0x02` delimiter). CryptoKit has every primitive needed.
- **Render** with the same rules as the Service Worker module: `v` must be `1`; `event` pushes
  use `category` and `preview` as plain text, others use generic text per `type`
  (`wake`, `activation`, `expiring`, `test`). Unknown values get generic text.
- **Control pushes.** `activation` carries a code the app posts with its bearer token
  (`POST /subscriptions/<sub>/activate`); `expiring` should trigger a renew. Do this from the
  app (a background task or next launch) if the NSE has no network budget, but still rewrite
  the alert.
- **Routing.** APNs assigns the notification identifier, so store `sub` and `to` (and the event
  `id`) in `userInfo` for tap routing and dedupe; the same event can arrive twice.
- **At each start**, `didRegisterForRemoteNotificationsWithDeviceToken` reports the device token:
  give it to the bridge (`PUT /v1/handles/<handle>/token`). `200` says that nothing changed. With
  `202` it is a new one: answer the challenge with `verify`; the endpoint stays the same, so
  gateway subscriptions that are still `active` need no change.

## What is kept, and for how long

One table: the handle and its secret (both hashed), the device token, the gateway's key, and
times. Never a push. **The device token is readable**, because Apple has to be given it: whoever
gets the file and a key of yours can send to these phones, so protect both.

- An unconfirmed handle goes after an hour, its device token after ten minutes.
- A handle is over when the app revokes it, when Apple calls the phone gone, and when it was not
  used for 90 days. Used means that Apple took a push for it, or that the app came: it gives its
  device token at each start. The device token of a handle that is over is removed at once; its
  gateway gets `410` for 30 days, the usual length of a lease, and then the row goes.
- Removed means from `bridge.sqlite` and from `bridge.sqlite-wal` beside it. One that was replaced or
  never confirmed leaves the second file with the clean-up every ten minutes; so does any other
  that was removed while a backup was being made.

A file of the example (`examples/apns-bridge`) is upgraded when it is opened. Handles the app had
confirmed go on working; an older bridge does not open the file any more.

## What it learns, and running a gateway as well

The bridge knows the phone, the gateway's key, when pushes come and how long they are, and from the
number of proofs about how many accounts are on the phone. It never sees what is in a push. Whose
phone it is it learns only from an app that asks for version 1 of the proof.

**The gateway knows person and handle, the bridge handle and phone. Whoever has both tables can join
them by the handle, and nothing in the protocol prevents that.** As long as somebody else runs the
gateway, nobody has both. If you run one yourself:

- **Keep the two apart**: a process, database, secret key, `LOG_SALT`, `METRICS_TOKEN` and backup for
  each, the backups in different places. Best on two machines, or with two users that cannot
  read each other's files.
- **No access log at either.** When somebody registers, their phone talks to both within seconds. A
  proxy in front of both that logs addresses writes the join down by itself, and so do two proxies.
- **The times alone are enough on a quiet pair**: `handle verified` here and `subscription created` there,
  a second apart. Set `LOG_LEVEL=warn` at one of them, keep logs for days and not for months, and do
  not collect the logs or metrics of both in one place.
- **Say it to your users**, for example: "The gateway knows which account gets notifications, the
  bridge knows which phone. We run both and could put the two together. We keep them apart and do not."

By themselves the two give nothing away about each other: a test runs both and looks through every
answer, log line and metric of one for what only the other knows. The bridge's log names a handle
only as a salted hash.

## Recovery after `410`

When APNs reports the old token unregistered, the bridge answers `410` and the gateway marks
every subscription on that endpoint `gone`; it sends nothing to them again, even after the
bridge mapping is fixed. Updating the token at the bridge is therefore not enough. In the
foreground, after the token change is verified, the app does this **for each account** that
used the handle:

1. Get a fresh proof: `verify` with `recipient_hash` and `p256dh` (right after the token change),
   or `POST /v1/handles/<handle>/proof`.
2. `PUT /subscriptions/<id>/endpoint` at the gateway with the same `endpoint`, the account's
   `keys`, `vapid_public_key` and the fresh `bridge_proof` (bearer token; same origin). The
   gateway answers `200` and the subscription is `active` again; `pending_activation` where nobody
   listed the bridge, and the activation push follows. A re-create (NIP-98 `POST
   /subscriptions` with the same endpoint and the fresh proof) revives it as well.

The app can tell that this is needed from `GET /subscriptions/<id>` (`status: "gone"`). The
end-to-end test `test/through-gateway.test.ts` runs this sequence against the reference
gateway.
