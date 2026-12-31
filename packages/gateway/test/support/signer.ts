/** A made-up signer that somebody holds in their hand (NIP-42 sign-in, GUIDE §1.15). */
import { type EventTemplate, finalizeEvent, getPublicKey } from "@nostr-push/protocol";
import { type AuthSigner, SignerRefused, signInTemplate } from "../../src/signer.ts";

export class MadeUpSigner implements AuthSigner {
  readonly pubkey: string;
  readonly #sk: Uint8Array;
  /** What it was asked for, and when (ms). */
  readonly asked: { relay: string; challenge: string; at: number }[] = [];
  /** `hold`: it answers when `release` is called, or never. */
  does: "sign" | "hold" | "refuse" = "sign";
  /** Signs another event than the one it was asked for. */
  instead: ((t: EventTemplate) => unknown) | undefined;
  reachable = true;
  #held: (() => void)[] = [];

  constructor(sk: Uint8Array) {
    this.#sk = sk;
    this.pubkey = getPublicKey(sk);
  }

  async signIn(relay: string, challenge: string): Promise<unknown> {
    this.asked.push({ relay, challenge, at: Date.now() });
    if (this.does === "refuse") {
      throw new SignerRefused("no");
    }
    const template = signInTemplate(relay, challenge);
    if (this.does === "hold") {
      await new Promise<void>((resolve) => this.#held.push(resolve));
    }
    return this.instead ? this.instead(template) : finalizeEvent(template, this.#sk);
  }

  /** Answers everything it was asked and left lying. */
  release(): number {
    const held = this.#held;
    this.#held = [];
    for (const answer of held) {
      answer();
    }
    return held.length;
  }
}
