/** Thin adapter: any NDK signer (private key, NIP-07, NIP-46) as a NIP-07-shaped signer. */
import { type NDKSigner, NDKUser } from "@nostr-dev-kit/ndk";
import {
  type EventTemplate,
  getEventHash,
  type Nip07Signer,
  type NostrEvent,
} from "@nostr-push/protocol";

export const ndkSigner = (signer: NDKSigner): Nip07Signer => ({
  getPublicKey: async () => (await signer.user()).pubkey,
  signEvent: async (t: EventTemplate): Promise<NostrEvent> => {
    const pubkey = (await signer.user()).pubkey;
    const unsigned = {
      kind: t.kind,
      created_at: t.created_at,
      tags: t.tags,
      content: t.content,
      pubkey,
    };
    const id = getEventHash(unsigned);
    const sig = await signer.sign({ ...unsigned, id });
    return { ...unsigned, id, sig };
  },
  nip44: {
    encrypt: (pubkey, plaintext) => signer.encrypt(new NDKUser({ pubkey }), plaintext, "nip44"),
    decrypt: (pubkey, ciphertext) => signer.decrypt(new NDKUser({ pubkey }), ciphertext, "nip44"),
  },
});
