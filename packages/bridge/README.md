# @nostr-push/bridge

A blind Web Push → APNs bridge for native iOS apps, as described in
[NIP-WP "Bridges"](../../spec/NIP-WP.md) and [GUIDE §3](../../spec/GUIDE.md). It forwards the
still-encrypted RFC 8291 body to APNs; only the app's Notification Service Extension (NSE) can
decrypt it. This is an example: the app authentication is a shared token, and there are no
real Apple credentials in this repository.

> **Not for production as is.** `APP_AUTH_TOKEN` is one static secret shipped in every copy
> of the app, so anyone who extracts it can ask for handles, and there is no rate limit on
> issuance. The device-possession check below keeps such a caller from binding someone
> else's device token (they never receive its challenge), but a production bridge should
> authenticate app instances (App Attest / DeviceCheck, or accounts) and rate-limit
> issuance per app instance and per device token.

```sh
cp .env.example .env   # fill in keys; never commit them
pnpm --filter @nostr-push/bridge build
node --env-file=.env packages/bridge/dist/main.js
```

## API

| Who | Request | Auth | Result |
| --- | --- | --- | --- |
| anyone | `GET /.well-known/nostr-push-bridge.json` | none (CORS `*`) | `{"pubkeys": [...]}` |
| app | `POST /v1/handles` `{environment?, device_token, vapid_public_key}` | `Bearer APP_AUTH_TOKEN` | `201 {handle, handle_secret, endpoint, vapid_public_key, verification: "pending"}`; a challenge push goes to `device_token` |
| app | `POST /v1/handles/<handle>/verify` `{code, recipient?, p256dh?}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof?}`; `403 challenge` for a wrong, used or expired code |
| app | `POST /v1/handles/<handle>/proof` `{recipient, p256dh}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof}`; `409 unverified` before `verify` |
| app, at each start | `PUT /v1/handles/<handle>/token` `{device_token}` | `Bearer handle_secret` | `200 {verification: "verified"}` if it is the one the handle has; else `202 {verification: "pending"}`, and a challenge push goes to the new token. `401` or `410`: the handle is no more, ask for a new one |
| app | `DELETE /v1/handles/<handle>` | `Bearer handle_secret` | `204` (handle revoked) |
| gateway | `POST /v1/apns/<production\|sandbox>/<handle>` (RFC 8030) | VAPID | see below |

- A handle is issued for **one gateway VAPID public key** (an RFC 8292 §4 restricted
  subscription). An app that uses several gateways gets one handle per gateway.
- **Device possession.** Issuance and token changes send a background push
  (`apns-push-type: background`, `{"aps":{"content-available":1},"np_challenge":"<code>"}`,
  nothing shown) to the device token. The app reads `np_challenge` in
  `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)` and posts it to
  `verify` within 10 minutes (5 wrong codes drop the challenge). Until then a new handle
  forwards nothing and gets no proof, and a changed token is held pending while deliveries
  keep going to the verified token. If the challenge does not arrive (iOS may delay or drop
  background pushes), the app repeats the issuance or the `PUT …/token`, which sends a new
  code. An APNs `BadDeviceToken`/`410` on the challenge answers `400 device_token` (and an
  issuance keeps no handle).
- `bridge_proof` signs `["nostr-push-bridge-proof",1,endpoint,vapid_public_key,recipient,p256dh,expires_at]`
  with BIP-340 (`PROOF_TTL_SECONDS`, default 10 minutes). The app passes `endpoint` and
  `bridge_proof` to the gateway's create or `PUT /endpoint`. Several accounts on one device
  share the handle and get one proof each.

## Delivery

In this order, so nothing about a handle is disclosed and nothing is forwarded to an
unauthenticated sender. Steps 1–3 run on the headers before the body is read, so an
unauthenticated oversized request also gets `401`/`403`, never `413`. Steps 4–7 use the
handle as read again after the body arrived, so a revocation or a verified token change that
completed meanwhile applies to the delivery:

1. VAPID `Authorization` missing, malformed, badly signed, wrong `aud` or expired → `401`.
2. Unknown or not yet verified handle, or the path's environment differs from the handle's →
   `404`.
3. VAPID `k` is not the key the handle is bound to → `403`.
4. Revoked handle, or a device token APNs already reported unregistered → `410`.
5. `Content-Encoding` other than `aes128gcm` → `415`; missing `TTL` or bad `Urgency` → `400`.
6. Envelope over the APNs limit (4096 bytes) → `413` without forwarding.
7. Forward to APNs: `apns-push-type: alert`, `apns-topic`, `apns-expiration` = now + TTL (`0`
   for TTL 0), `apns-priority` 10 for `Urgency: high` else 5, and the envelope
   `{"aps":{"alert":{"title":"Nostr","body":"New notification"},"mutable-content":1},"wp":"<base64 body>"}`.

Response mapping (GUIDE §3):

| APNs | Bridge answers |
| --- | --- |
| `200` | `201` with `Location` |
| `410`, `400 BadDeviceToken` | `410` if the handle still maps to the token that was used, else `503` |
| other `400` (`DeviceTokenNotForTopic`, …), `403`, `404` | `502` (never read as a key mismatch) |
| `413` | `413` |
| `429` for the device token | `429` with `Retry-After`, remembered for that handle only |
| `429 TooManyProviderTokenUpdates`, `5xx`, unreachable | `503` with `Retry-After` |

Logs carry no bodies, device tokens, secrets, pubkeys or raw handles (handles are salted
hashes).

## Notification Service Extension notes

The app must show something for every push: iOS shows the fallback alert if the NSE fails or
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
