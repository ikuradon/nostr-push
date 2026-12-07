/** Signers bound to one account, for operations that must not act for any other. */
import { type Nip07Signer, verifyEvent } from "@nostr-push/protocol";
import { NeedsSignerError, SignerMismatchError, SignerUnavailableError } from "./errors.ts";

/**
 * A signer for start-up upkeep: it answers `getPublicKey` with the known `account` but never
 * signs or encrypts (`NeedsSignerError`), so background work cannot open signer or login UI.
 */
export const neverSigner = (account: string): Nip07Signer => {
  const refuse = async (): Promise<never> => {
    throw new NeedsSignerError();
  };
  return {
    getPublicKey: async () => account,
    signEvent: refuse,
    nip44: { encrypt: refuse, decrypt: refuse },
  };
};

const fromSigner = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (e) {
    if (
      e instanceof NeedsSignerError ||
      e instanceof SignerMismatchError ||
      e instanceof SignerUnavailableError
    ) {
      throw e;
    }
    throw new SignerUnavailableError(e);
  }
};

/**
 * `signer` bound to `account`: `getPublicKey` must answer `account`, and every signed event
 * must be a valid event (id and signature) of `account`, else `SignerMismatchError`. With
 * `activeAccount` (the account logged in now), it must still be `account` before and after
 * signing. Errors of the signer itself become `SignerUnavailableError`. `nip44` has only
 * `encrypt`, and only if `signer` has it.
 */
export const bindSigner = (
  signer: Nip07Signer,
  account: string,
  activeAccount?: () => string | null | undefined,
): Nip07Signer => {
  const checkActive = (): void => {
    if (!activeAccount) {
      return;
    }
    const active = activeAccount();
    if (active !== account) {
      throw new SignerMismatchError(account, active ?? "");
    }
  };
  const nip44 = signer.nip44;
  return {
    getPublicKey: async () => {
      checkActive();
      const pubkey = await fromSigner(() => signer.getPublicKey());
      if (pubkey !== account) {
        throw new SignerMismatchError(account, pubkey);
      }
      return account;
    },
    signEvent: async (template) => {
      checkActive();
      const event = await fromSigner(() => signer.signEvent(template));
      checkActive();
      if (event?.pubkey !== account || !verifyEvent(event)) {
        throw new SignerMismatchError(account, event?.pubkey ?? "");
      }
      return event;
    },
    ...(nip44
      ? {
          nip44: {
            encrypt: (pubkey: string, plaintext: string) =>
              fromSigner(() => nip44.encrypt(pubkey, plaintext)),
          },
        }
      : {}),
  };
};
