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
  #held: { relay: string; answer: () => void }[] = [];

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
      await new Promise<void>((answer) => this.#held.push({ relay, answer }));
    }
    return this.instead ? this.instead(template) : finalizeEvent(template, this.#sk);
  }

  /** Answers what it was asked and left lying, about one relay or all. */
  release(about?: string): number {
    const held = this.#held.filter((h) => about === undefined || h.relay === about);
    this.#held = this.#held.filter((h) => !held.includes(h));
    for (const { answer } of held) {
      answer();
    }
    return held.length;
  }
}
