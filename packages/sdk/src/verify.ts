/**
 * `@nostr-push/sdk/verify`: the built-in verifier (BIP-340 on @noble/curves). Pass it as a
 * `Verifier` where one is required, or bring your own (e.g. nostr-tools `verifyEvent`) and
 * leave this entry out of the bundle.
 */
import { verifyEvent as verify } from "@nostr-push/protocol";
import type { Verifier } from "./verifier.ts";

export type { Verifier } from "./verifier.ts";

/** Verifies shape, id and signature. Never throws. */
export const verifyEvent: Verifier = (event) => verify(event);
