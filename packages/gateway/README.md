# @nostr-push/gateway

Reference [NIP-WP](../../spec/NIP-WP.md) push gateway, pilot stage 1: **relay-attached mode**
(`watches_external: false`, `accepts_nip9a: false`). It implements the operation table of the
NIP and follows [GUIDE §1–2](../../spec/GUIDE.md).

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
  storm counters and NIP-98 replay ids.
- **Relays** (`src/relay`): per attached relay one **privileged** connection that answers
  NIP-42 `AUTH` as the gateway key (restricted kinds `1059`/`4`, plus `PRIVILEGED_PUBLIC_KINDS`
  for mixed-ACL kinds) and one **anonymous** connection for public kinds. One REQ per
  (subscription, filter group, connection). An event is anonymously readable only if it came on
  the anonymous connection or an anonymous read by id finds it; otherwise previews are omitted.
- **Read policy** (`src/read-policy.ts`): `may_read(recipient | anonymous, event)`. Default
  `deny`. `MAY_READ=p-tag` enables the reference hook; `MAY_READ=command:<path>` runs a
  JSON-lines plugin (`{"id","who","event"}` → `{"id","result":"allow"|"deny"}`). Errors and
  timeouts deny.
- **Intake** (`src/intake.ts`): classification (GUIDE §1.3), preferences, `follows`, pubkey
  mutes (explicit and public `kind:10000`), suppress ids, freshness by gateway clock, and one
  transaction for seen id + queued push + live checkpoint. Baseline on first REQ, frozen
  checkpoint during catch-up (a failed commit keeps it frozen), liveness probes advance quiet
  checkpoints, clamped catch-up windows are reported as `gap`.
- **Delivery** (`src/delivery/sender.ts`): RFC 8291 `aes128gcm`, padding to 256-byte steps within
  `max_payload_bytes`, RFC 8292 VAPID, TTL/Urgency per category, deadline-bounded retries,
  `404/410 → gone` only for the current endpoint revision, `413 →` one wake-only retry, `429`
  backoff per push host, never `gone` on `401/403` from a proof-required bridge, storm
  coalescing into one counted wake-only push.
- **Leases**: one expiring push 36 h before expiry, deletion at expiry, seen-id pruning.
- **Operations**: `GET /healthz` is `503` unless every attached relay is subscribed and caught
  up; `GET /metrics` (Prometheus) reports relay last-event age, subscribed/caught-up, pending
  REQs, cursor lag (oldest active checkpoint), queue depth and counters.
- **Logs** carry only whitelisted fields: no event content, previews, payloads, tokens or
  endpoints; pubkeys as salted hashes.
- **Endpoint rules** (`src/net.ts`): `https:` only, no userinfo, DNS-resolved addresses checked
  against private/loopback/link-local/CGNAT/multicast/ULA ranges at connect time, no redirects,
  5 s connect / 15 s total timeouts. Bridge key documents are fetched under the same rules.

## Attached relay (read grant)

The gateway pubkey must be a privileged reader on each attached relay: after NIP-42 `AUTH`
as that pubkey, the relay serves AUTH-gated events addressed to registered users. Stock
strfry cannot do this; the reference approach is a patched strfry with a configured list of
privileged reader pubkeys (GUIDE §2.1). The relay must disclose the grant in its terms and
NIP-11 `description`, and advertise `push_gateway`.

The integration tests run against an in-process relay (`test/support/relay.ts`) that
implements NIP-01, NIP-42 and such an allowlist, because a patched strfry image is not
available in CI.

## Not in stage 1

NIP-9A callbacks, external relays, zaps, private mutes, word/thread mutes, `/suppress`
(account-wide), VAPID rotation. Design reference: [coracle-social/nps](https://github.com/coracle-social/nps)
(MIT) was reviewed; its architecture differs (per-device channel registration rather than
NIP-WP subscriptions), so no code was copied.
