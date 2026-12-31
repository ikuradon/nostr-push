# nostr-push

An open push-notification system for Nostr clients, built on standard Web Push.

- `spec/NIP-WP.md` — draft NIP: the interop contract between clients, relays, push gateways and native-app bridges (draft, wire version 1).
- `spec/GUIDE.md` — non-normative implementation guide.

Packages (pnpm workspace, TypeScript, Node LTS):

- `packages/protocol` — wire types, JSON Schemas and validators, relay URL normalisation, NIP-98, `bridge_proof`, Web Push crypto, shared fixtures.
- `packages/sdk` — library-agnostic client SDK (NIP-07-shaped signer; NDK, nostr-tools and rx-nostr adapters).
- `packages/sw` — dependency-free Service Worker module (`importScripts` and ESM).
- `packages/gateway` — reference gateway (HTTP API, SQLite, NIP-42 privileged reader of attached relays, NIP-9A callbacks, optional reading of outside relays, a mode for one person that signs in to their relays as them, Web Push delivery) with integration tests against an in-process relay.
- `packages/bridge` — blind Web Push → APNs bridge for whoever publishes an app: one instance for one app, for every gateway (handles bound to a gateway VAPID key, device-possession check, `bridge_proof`, response mapping, notes for the notification extension).

`fixtures/native` holds what an app behind a bridge meets, as JSON files its tests can use. `fixtures/sdk-before-opt-in`
holds an earlier SDK with what it got from the gateway of its time: a test runs it against the gateway of today.

For somebody who wants a gateway of their own, `packages/gateway/examples/personal` says how to run one, on a machine
with Docker or at a hosting platform. `docs/hosting-for-others.md` is for whoever runs them for other people.

Spec ambiguities found while implementing are tracked in `docs/spec-notes.md`.

## Development

```sh
pnpm install
pnpm lint        # Biome (lint + format check)
pnpm typecheck
pnpm test        # Vitest
pnpm build
pnpm fixtures    # writes fixtures/native anew, when a test says they are not current
```

Status: draft, pilot in progress. Feedback welcome via issues.
