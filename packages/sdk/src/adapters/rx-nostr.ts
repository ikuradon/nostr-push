/** Thin adapter: an rx-nostr `EventSigner` (e.g. `seckeySigner`, `nip07Signer`). */
import type { EventTemplate, Nip07Signer, NostrEvent } from "@nostr-push/protocol";
import type { EventSigner } from "rx-nostr";

export const rxNostrSigner = (signer: EventSigner): Nip07Signer => ({
  getPublicKey: () => signer.getPublicKey(),
  signEvent: async (t: EventTemplate) =>
    (await signer.signEvent({
      kind: t.kind,
      created_at: t.created_at,
      tags: t.tags,
      content: t.content,
    })) as NostrEvent,
});
