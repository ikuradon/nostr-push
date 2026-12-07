/** Signers bound to one account, for operations that must not act for any other. */
import { type Nip07Signer, type NostrEvent, verifyEvent } from "@nostr-push/protocol";
import { NeedsSignerError, SignerMismatchError, SignerUnavailableError } from "./errors.ts";
import { checkEvent, type Verifier } from "./verifier.ts";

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

const plainEvent = (e: NostrEvent): NostrEvent => ({
  id: e.id,
  pubkey: e.pubkey,
  created_at: e.created_at,
  kind: e.kind,
  tags: Array.isArray(e.tags) ? e.tags.map((t) => (Array.isArray(t) ? [...t] : t)) : e.tags,
  content: e.content,
  sig: e.sig,
});

/**
 * `signer` bound to `account`: `getPublicKey` must answer `account`, and every signed event
 * must be a valid event (id and signature) of `account`, else `SignerMismatchError`. With
 * `activeAccount` (the account logged in now), it must still be `account` before signing,
 * after signing and after the (possibly asynchronous) verification. Errors of the signer
 * itself become `SignerUnavailableError`, and so does a verification that timed out (rejected
 * with a `TimeoutError`; `detail: "verifierTimeout"`). `nip44` has only `encrypt`, and only if
 * `signer` has it. `opts.verify` replaces the built-in signature check (design §17); the id is
 * still recomputed by the SDK.
 */
export const bindSigner = (
  signer: Nip07Signer,
  account: string,
  activeAccount?: () => string | null | undefined,
  opts: { verify?: Verifier } = {},
): Nip07Signer => bindSignerWith(signer, account, activeAccount, opts.verify ?? verifyEvent);

/** `bindSigner` with a required verifier; uses no curve code itself. */
export const bindSignerWith = (
  signer: Nip07Signer,
  account: string,
  activeAccount: (() => string | null | undefined) | undefined,
  verify: Verifier,
): Nip07Signer => {
  const checkActive = (): void => {
    if (!activeAccount) {
      return;
    }
    let active: string | null | undefined;
    try {
      active = activeAccount();
    } catch {
      active = undefined; // an app callback that fails knows no active account
    }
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
      const signed = await fromSigner(() => signer.signEvent(template));
      checkActive();
      // Verify and return a plain copy: the signer's object could change after the check.
      const event = signed ? plainEvent(signed) : undefined;
      // A verifier that timed out gave no verdict on the event: not "another account's".
      let late: unknown;
      const check: Verifier = (e) =>
        Promise.resolve(verify(e)).catch((x) => {
          late = x?.name === "TimeoutError" && x;
          throw x;
        });
      if (event?.pubkey !== account || !(await checkEvent(check, event))) {
        if (late) {
          checkActive(); // an account change wins over the timeout
        }
        throw late
          ? new SignerUnavailableError(late, "verifierTimeout")
          : new SignerMismatchError(account, event?.pubkey ?? "");
      }
      // The verifier may be asynchronous: the account can have changed meanwhile.
      checkActive();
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
