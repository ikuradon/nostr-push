# nostr-push

An open push-notification system for Nostr clients, built on standard Web Push.

- `spec/NIP-WP.md` — draft NIP: the interop contract between clients, relays, push gateways and native-app bridges (draft, wire version 1).
- `spec/GUIDE.md` — non-normative implementation guide.

Packages (pnpm workspace, TypeScript, Node LTS):

- `packages/protocol` — wire types, JSON Schemas and validators, relay URL normalisation, NIP-98, `bridge_proof`, Web Push crypto, shared fixtures.

Planned in pilot stage 1: a reference gateway, a library-agnostic TypeScript client SDK with a Service Worker module, and a sample APNs bridge.

Spec ambiguities found while implementing are tracked in `docs/spec-notes.md`.

## Development

```sh
pnpm install
pnpm lint        # Biome (lint + format check)
pnpm typecheck
pnpm test        # Vitest
pnpm build
```

Status: draft, pilot in progress. Feedback welcome via issues.
