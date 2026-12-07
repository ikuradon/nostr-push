/** Thin adapter: a nostr-tools secret key as a NIP-07-shaped signer. */
import type { EventTemplate, Nip07Signer, NostrEvent } from "@nostr-push/protocol";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";

export const nostrToolsSigner = (secretKey: Uint8Array): Nip07Signer => ({
  getPublicKey: async () => getPublicKey(secretKey),
  signEvent: async (t: EventTemplate) =>
    finalizeEvent(
      { kind: t.kind, created_at: t.created_at, tags: t.tags, content: t.content },
      secretKey,
    ) as NostrEvent,
  nip44: {
    encrypt: async (pubkey, plaintext) => encrypt(plaintext, getConversationKey(secretKey, pubkey)),
    decrypt: async (pubkey, ciphertext) =>
      decrypt(ciphertext, getConversationKey(secretKey, pubkey)),
  },
});
