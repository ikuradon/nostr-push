# @nostr-push/protocol

Shared wire layer for [NIP-WP](../../spec/NIP-WP.md) (wire version `1`):

- Wire types for every body: metadata, create, change, settings, entry, payload, diagnostics, errors.
- JSON Schemas (`schemas`) and a small CSP-safe validator (`validate`). Schemas check shape;
  `checkPreferences` checks a body against advertised vocabulary and limits.
- Relay URL normalisation (`normalizeRelayUrl`), `push_origins` matching.
- NIP-98 signing and verification with the NIP-WP additions (`signNip98`, `verifyNip98`).
- `bridge_proof` canonical form, BIP-340 signing and verification, in both versions: naming the
  recipient, or a hash that hides it (`blindedRecipient`).
- Category classification with the reference reply/mention rule (GUIDE §1.3).
- Preview text as one readable line (`previewText`, `previewLine`; GUIDE §1.6), also in
  `@nostr-push/protocol/light`.
- Payload type detection in the NIP's order (`payloadType`).
- `@nostr-push/protocol/webpush`: RFC 8291 `aes128gcm` encryption/decryption and RFC 8292
  VAPID on WebCrypto.
- `@nostr-push/protocol/fixtures`: shared test fixtures (GUIDE §3 bridge_proof vectors and
  negatives, GUIDE §1.3 classification table, preview cases, RFC 8291 vector, sample bodies). All keys in
  fixtures are throwaway test values.

Runtime dependencies: `@noble/curves`, `@noble/hashes` (secp256k1 and SHA-256).
