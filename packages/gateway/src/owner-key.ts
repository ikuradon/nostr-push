/**
 * `OWNER_KEY_FILE`: the secret key of the person a personal gateway is for (GUIDE §1.15). Whoever has it
 * is that person, for ever, so it is read once, into the one object that signs sign-ins and nothing
 * else. It is in no setting, no error and no log.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { nip19 } from "nostr-tools";
import { KeySigner } from "./signer.ts";

/** An `nsec` with a line's end has 64 bytes. Anything much longer is another file. */
const MAX_BYTES = 256;

const secretKey = (text: string): Uint8Array | undefined => {
  if (/^[0-9a-f]{64}$/i.test(text)) {
    return new Uint8Array(Buffer.from(text, "hex"));
  }
  try {
    const { type, data } = nip19.decode(text);
    return type === "nsec" ? data : undefined;
  } catch {
    // The reason would repeat the key.
    return undefined;
  }
};

const readPrivately = (path: string): string => {
  let file: number;
  try {
    // Not to wait for ever where the path is a pipe.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    // Without the path: somebody may have put the key itself there.
    throw new Error("OWNER_KEY_FILE cannot be read (it takes the path of a file, never the key)");
  }
  try {
    // Of the open file, so that it cannot be another one a moment later.
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      throw new Error("OWNER_KEY_FILE is not a file with a key and nothing else");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        "OWNER_KEY_FILE can be read by others: chmod 400, owned by the gateway's user",
      );
    }
    return readFileSync(file, "utf8").trim();
  } finally {
    closeSync(file);
  }
};

/** Reads the key into a signer, or stops the start. */
export const ownerSigner = (path: string, owner: string): KeySigner => {
  const key = secretKey(readPrivately(path));
  if (!key) {
    throw new Error("OWNER_KEY_FILE holds no secret key (nsec1… or 64 hex digits)");
  }
  let signer: KeySigner | undefined;
  try {
    signer = new KeySigner(key);
  } catch {
    // Zero or too large for a key.
  }
  if (signer?.pubkey !== owner) {
    throw new Error("OWNER_KEY_FILE holds the key of somebody else than OWNER");
  }
  return signer;
};
