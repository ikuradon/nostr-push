/**
 * Who may open the setup page of a personal gateway (GUIDE §1.15): whoever has the code that the program
 * printed, and then the session it is exchanged for. The database holds their hashes alone. The gateway
 * and its admin tool both use this, on the same database.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Store } from "./db.ts";

/** How long a code from the command line is good for, and a session (seconds). */
export const CODE_SECONDS = 3600;
export const SESSION_SECONDS = 3600;

/** Without i, l, o and u, so that a code can be read out and typed. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";
/** 130 bits. */
const LENGTH = 26;

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What somebody typed, as it was printed. */
const asPrinted = (typed: string): string =>
  typed
    .toLowerCase()
    .replace(/[^0-9a-z]/g, "")
    .replace(/o/g, "0")
    .replace(/[il]/g, "1");

/** A new code in place of the one before. `until`: null while no signer has been paired. */
export const issueCode = (store: Store, until: number | null): string => {
  const code = [...randomBytes(LENGTH)].map((b) => LETTERS[b % LETTERS.length]).join("");
  store.setSetupCode(hashOf(code), until);
  return code.replace(/(.{5})(?=.)/g, "$1-");
};

export const takeCode = (store: Store, typed: string, now: number): boolean =>
  store.takeSetupCode(hashOf(asPrinted(typed)), now);

/** The secret of a new session. */
export const openSession = (store: Store, now: number, seconds = SESSION_SECONDS): string => {
  const secret = randomBytes(32).toString("base64url");
  store.addSetupSession(hashOf(secret), now + seconds);
  return secret;
};

export const hasSession = (store: Store, secret: string, now: number): boolean =>
  store.hasSetupSession(hashOf(secret), now);

export const closeSession = (store: Store, secret: string): void =>
  store.dropSetupSession(hashOf(secret));
