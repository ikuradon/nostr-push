# @nostr-push/bridge

A phone cannot receive Web Push. This bridge takes the push of a [NIP-WP](../../spec/NIP-WP.md)
gateway and hands it to Apple **unopened**: it holds no key to the encrypted body, only the app's
Notification Service Extension (NSE) does. See [GUIDE §3](../../spec/GUIDE.md).

It belongs to **whoever publishes the app**, never to a gateway: only the publisher has Apple's keys.
One instance serves one app, and every gateway its users choose.

```sh
cp .env.example .env   # fill in keys; never commit them
pnpm --filter @nostr-push/bridge... build
node --env-file=.env packages/bridge/dist/main.js
```

As an image, built from the repository root (it runs as the image's `node` user, uid 1000):

```sh
docker build -f packages/bridge/Dockerfile -t nostr-push-bridge .
docker run -d --env-file bridge.env -v nostr-push-bridge:/data -v ./keys:/keys:ro \
  -p 8081:8081 nostr-push-bridge
```

`.env.example` lists every setting. An env file made from it must leave `DB_PATH` out for the image.

- **Apple's keys.** The newer ones work for the sandbox or for production, not for both: set
  `APNS_SANDBOX_KEY_ID` and `APNS_SANDBOX_KEY_PATH`, `APNS_PRODUCTION_KEY_ID` and
  `APNS_PRODUCTION_KEY_PATH`; or `APNS_KEY_ID` and `APNS_PRIVATE_KEY_PATH` for an older one that
  does both. Without a key for an environment, a
  registration there gets `400 environment_unavailable`. The files are read once at the start;
  one that every user of the machine can read is refused.
- **Behind a reverse proxy** set `TRUST_PROXY=1`, or all phones share one address and its limit (the
  log says so once). The path of a request holds the handle, and the client address is the phone's:
  turn the proxy's access log off for the bridge.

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

To test an app or its extension without any server, use the files in
[`fixtures/native`](../../fixtures/native/README.md): one push of each type with the keys that open
it, and every document, answer and error the app meets.

No phone gets anything this way. `xcrun simctl push` can show such a payload in a simulator, but only
the words for when the extension does not run: the simulator starts no extensions.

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

  They are kept in memory, but for the handles. Mobile networks put many phones behind one IPv4
  address: raise the first one when the log often says `registration refused` with `address`. Three
  codes an hour also mean that a phone at a fourth gateway waits for its handle there; iOS would
  drop more background pushes anyway.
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
| app | `POST /v1/handles/<handle>/verify` `{code, recipient?, p256dh?}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof?}`; `403 challenge` for a wrong, used or expired code; `429 limit` if the device token has its ten handles: revoke one and send the same code again |
| app | `POST /v1/handles/<handle>/proof` `{recipient, p256dh}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof}`; `409 unverified` before `verify`, and when the phone was called gone |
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
- `bridge_proof` signs `["nostr-push-bridge-proof",1,endpoint,vapid_public_key,recipient,p256dh,expires_at]`
  with BIP-340 (`PROOF_TTL_SECONDS`, default 10 minutes). The app passes `endpoint` and
  `bridge_proof` to the gateway's create or `PUT /endpoint`. Several accounts on one device
  share the handle and get one proof each.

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

Logs carry no bodies, device tokens, secrets, pubkeys, client addresses or raw handles (handles are
hashes with `LOG_SALT`; without one, the salt is new at each start).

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

A file of the example (`examples/apns-bridge`) is upgraded when it is opened. Handles the app had
confirmed go on working; an older bridge does not open the file any more.

## Recovery after `410`

When APNs reports the old token unregistered, the bridge answers `410` and the gateway marks
every subscription on that endpoint `gone`; it sends nothing to them again, even after the
bridge mapping is fixed. Updating the token at the bridge is therefore not enough. In the
foreground, after the token change is verified, the app does this **for each account** that
used the handle:

1. Get a fresh proof: `verify` with `recipient` and `p256dh` (right after the token change),
   or `POST /v1/handles/<handle>/proof`.
2. `PUT /subscriptions/<id>/endpoint` at the gateway with the same `endpoint`, the account's
   `keys`, `vapid_public_key` and the fresh `bridge_proof` (bearer token; same origin). The
   gateway answers `200` and the subscription is `active` again. A re-create (NIP-98 `POST
   /subscriptions` with the same endpoint and the fresh proof) revives it as well.

The app can tell that this is needed from `GET /subscriptions/<id>` (`status: "gone"`). The
end-to-end test `test/through-gateway.test.ts` runs this sequence against the reference
gateway.
