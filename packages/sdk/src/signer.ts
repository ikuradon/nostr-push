import type { Nip07Signer } from "@nostr-push/protocol";

export type { Nip07Signer };

/** The NIP-07 signer at `window.nostr`, resolved lazily at call time. */
export const windowNostrSigner = (): Nip07Signer => {
  const get = (): Nip07Signer => {
    const g = globalThis as unknown as { nostr?: Nip07Signer; window?: { nostr?: Nip07Signer } };
    const signer = g.window?.nostr ?? g.nostr;
    if (!signer) {
      throw new Error("no NIP-07 signer at window.nostr");
    }
    return signer;
  };
  return {
    getPublicKey: () => get().getPublicKey(),
    signEvent: (e) => get().signEvent(e),
    nip44: {
      encrypt: (pubkey, plaintext) => {
        const n = get().nip44;
        if (!n) {
          throw new Error("signer has no nip44");
        }
        return n.encrypt(pubkey, plaintext);
      },
    },
  };
};
