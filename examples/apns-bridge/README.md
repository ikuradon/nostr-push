# Example APNs bridge

A blind Web Push → APNs bridge for native iOS apps, as described in
[NIP-WP "Bridges"](../../spec/NIP-WP.md) and [GUIDE §3](../../spec/GUIDE.md). It forwards the
still-encrypted RFC 8291 body to APNs; only the app's Notification Service Extension (NSE) can
decrypt it. This is an example: the app authentication is a shared token, and there are no
real Apple credentials in this repository.

```sh
cp .env.example .env   # fill in keys; never commit them
pnpm --filter @nostr-push/example-apns-bridge build
node --env-file=.env examples/apns-bridge/dist/main.js
```

## API

| Who | Request | Auth | Result |
| --- | --- | --- | --- |
| anyone | `GET /.well-known/nostr-push-bridge.json` | none (CORS `*`) | `{"pubkeys": [...]}` |
| app | `POST /v1/handles` `{environment?, device_token, vapid_public_key, recipient?, p256dh?}` | `Bearer APP_AUTH_TOKEN` | `201 {handle, handle_secret, endpoint, vapid_public_key, bridge_proof?}` |
| app | `POST /v1/handles/<handle>/proof` `{recipient, p256dh}` | `Bearer handle_secret` | `200 {endpoint, bridge_proof}` |
| app | `PUT /v1/handles/<handle>/token` `{device_token}` | `Bearer handle_secret` | `204` (handle and endpoint unchanged) |
| app | `DELETE /v1/handles/<handle>` | `Bearer handle_secret` | `204` (handle revoked) |
| gateway | `POST /v1/apns/<production\|sandbox>/<handle>` (RFC 8030) | VAPID | see below |

- A handle is issued for **one gateway VAPID public key** (an RFC 8292 §4 restricted
  subscription). An app that uses several gateways gets one handle per gateway.
- `bridge_proof` signs `["nostr-push-bridge-proof",1,endpoint,vapid_public_key,recipient,p256dh,expires_at]`
  with BIP-340 (`PROOF_TTL_SECONDS`, default 10 minutes). The app passes `endpoint` and
  `bridge_proof` to the gateway's create or `PUT /endpoint`. Several accounts on one device
  share the handle and get one proof each.

## Delivery

In this order, so nothing about a handle is disclosed and nothing is forwarded to an
unauthenticated sender:

1. VAPID `Authorization` missing, malformed, badly signed, wrong `aud` or expired → `401`.
2. Unknown handle, or the path's environment differs from the handle's → `404`.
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
- **Token changes.** When `didRegisterForRemoteNotificationsWithDeviceToken` reports a new
  token, call `PUT /v1/handles/<handle>/token`; the endpoint stays the same, so the gateway
  subscriptions need no change.
