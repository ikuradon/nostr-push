/**
 * The keys a personal gateway makes for itself at its first start (GUIDE §1.15): its Nostr key, the VAPID
 * pair and the salt of its log. They lie in one file beside the database, for the gateway's user alone.
 * Whoever runs a gateway for themselves does not have to make any, and to keep the volume is enough.
 *
 * The key of a pairing is sealed with the first of them, so this file together with the database is as
 * good as the right to sign in as the owner.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { DEFAULT_DB_PATH } from "./config.ts";

type Env = Record<string, string | undefined>;

const VAPID = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"] as const;
const NAMES = ["GATEWAY_SECRET_KEY", "LOG_SALT", ...VAPID];

const HEAD = `# Made by this gateway at its first start. Whoever has this file and the database can sign in to
# relays as its owner. Lost, the phones and browsers have to register anew.
`;

export const keysFileOf = (dbPath: string): string => `${dbPath}.keys`;

const read = (path: string): Env => {
  if (!existsSync(path)) {
    return {};
  }
  const lines = readFileSync(path, "utf8").split("\n");
  return Object.fromEntries(
    lines
      .map((line) => line.trim().split("=", 2) as [string, string])
      .filter(([name, value]) => NAMES.includes(name) && value),
  );
};

/** All or nothing: half a file would make another gateway of this one at the next start. */
const write = (path: string, keys: Env): void => {
  const fresh = `${path}.new`;
  const file = openSync(fresh, "w", 0o600);
  try {
    // One that was left there may have had other rights.
    fchmodSync(file, 0o600);
    writeSync(file, HEAD + NAMES.flatMap((n) => (keys[n] ? [`${n}=${keys[n]}\n`] : [])).join(""));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(fresh, path);
};

const vapidPair = (): Env => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { d = "", x = "", y = "" } = pair.privateKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.of(4),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]);
  return { VAPID_PUBLIC_KEY: point.toString("base64url"), VAPID_PRIVATE_KEY: d };
};

/**
 * The settings with the keys that nobody gave, made now or at an earlier start. Only with
 * `MODE=personal`: whoever serves others backs up keys apart from the database, and has to know them.
 */
export const withOwnKeys = (env: Env): Env => {
  if (env.MODE !== "personal") {
    return env;
  }
  const path = keysFileOf(env.DB_PATH ?? DEFAULT_DB_PATH);
  // Half a pair is a mistake of whoever gave it, and `loadConfig` says so.
  const pairIsGiven = VAPID.some((name) => env[name]);
  const wanted = NAMES.filter((n) => !env[n] && !(pairIsGiven && VAPID.some((v) => v === n)));
  if (wanted.length === 0) {
    return env;
  }
  try {
    const kept = read(path);
    if (wanted.some((name) => !kept[name])) {
      const made: Env = {
        GATEWAY_SECRET_KEY: randomBytes(32).toString("hex"),
        LOG_SALT: randomBytes(32).toString("hex"),
        ...vapidPair(),
      };
      const pairIsKept = VAPID.every((name) => kept[name]);
      for (const name of wanted) {
        if (!kept[name] || (VAPID.some((v) => v === name) && !pairIsKept)) {
          kept[name] = made[name];
        }
      }
      write(path, kept);
    } else {
      // A copy brought back from a backup may have come with the rights of any other file.
      chmodSync(path, 0o600);
    }
    return { ...env, ...Object.fromEntries(wanted.map((name) => [name, kept[name]])) };
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    throw new Error(
      `the gateway cannot keep its keys beside its database (${code ?? "unreadable"}): the directory of DB_PATH has to belong to the user it runs as`,
    );
  }
};
