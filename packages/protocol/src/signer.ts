import type { EventTemplate, NostrEvent } from "./event.ts";

/**
 * A NIP-07-shaped signer. `window.nostr` satisfies it, as do the thin adapters in
 * `@nostr-push/sdk` for NDK, nostr-tools and rx-nostr.
 */
export interface Nip07Signer {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<NostrEvent>;
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt?(pubkey: string, ciphertext: string): Promise<string>;
  };
}
