/** A NIP-07 test signer that counts its prompts and can refuse, hang or switch accounts. */
import {
  type EventTemplate,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Nip07Signer,
  type NostrEvent,
} from "@nostr-push/protocol";

export interface FakeSignerOptions {
  secretKey?: Uint8Array;
  /** Every call rejects (the user declined). */
  reject?: boolean;
  /** Every call stays pending forever. */
  hang?: boolean;
  /** After this many prompts the signer is another account (a switch in the signer UI). */
  switchTo?: { secretKey: Uint8Array; afterPrompts: number };
}

export interface FakeSigner extends Nip07Signer {
  /** The account the signer is now. */
  readonly pubkey: string;
  /** Calls of `getPublicKey` and `signEvent` (each may show UI in a real signer). */
  prompts: number;
  reject: boolean;
  hang: boolean;
  /** Become another account now. */
  switchTo(secretKey: Uint8Array): void;
}

export const fakeSigner = (opts: FakeSignerOptions = {}): FakeSigner => {
  let sk = opts.secretKey ?? generateSecretKey();
  let pubkey = getPublicKey(sk);
  const prompt = async (): Promise<void> => {
    signer.prompts++;
    if (opts.switchTo && signer.prompts > opts.switchTo.afterPrompts) {
      sk = opts.switchTo.secretKey;
      pubkey = getPublicKey(sk);
    }
    if (signer.hang) {
      await new Promise<never>(() => {});
    }
    if (signer.reject) {
      throw new Error("user rejected");
    }
  };
  const signer: FakeSigner = {
    get pubkey() {
      return pubkey;
    },
    prompts: 0,
    reject: opts.reject ?? false,
    hang: opts.hang ?? false,
    switchTo(next: Uint8Array) {
      sk = next;
      pubkey = getPublicKey(next);
    },
    async getPublicKey() {
      await prompt();
      return pubkey;
    },
    async signEvent(t: EventTemplate): Promise<NostrEvent> {
      await prompt();
      return finalizeEvent(t, sk);
    },
  };
  return signer;
};
