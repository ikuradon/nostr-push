/** The keys a personal gateway makes for itself (GUIDE §1.15): the first start, the next, an empty volume. */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPublicKey } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { nip19 } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GatewayConfig, loadConfig } from "../src/config.ts";
import { keysFileOf, withOwnKeys } from "../src/instance-keys.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nostr-push-keys-"));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

/** All that somebody has to fill in. */
const env = (over: Record<string, string> = {}): Record<string, string> => ({
  MODE: "personal",
  OWNER: nip19.npubEncode(getPublicKey(TEST_SECRET_KEYS.alice)),
  GATEWAY_ORIGIN: "https://push.example.com",
  OPERATOR_CONTACT: "mailto:me@example.com",
  DB_PATH: join(dir, "gateway.sqlite"),
  ...over,
});
const load = (over?: Record<string, string>): GatewayConfig => loadConfig(withOwnKeys(env(over)));
const keysOf = ({ pubkey, vapid, logSalt }: GatewayConfig) => [pubkey, vapid.publicKey, logSalt];
const file = () => keysFileOf(join(dir, "gateway.sqlite"));

describe("the keys of a personal gateway", () => {
  it("are made at the first start, for its user alone, and are the same at the next", () => {
    const first = load();
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(first.vapid.subject).toBe("mailto:me@example.com");
    // A copy that came back from a backup.
    chmodSync(file(), 0o644);
    expect(keysOf(load())).toEqual(keysOf(first));
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    rmSync(file());
    const other = keysOf(load());
    expect(other.filter((key) => keysOf(first).includes(key))).toEqual([]);
  });

  it("are a pair that signs", async () => {
    const { publicKey, privateKey } = load().vapid;
    const [x, y] = [publicKey, publicKey].map((k, i) =>
      Buffer.from(k, "base64url")
        .subarray(1 + 32 * i, 33 + 32 * i)
        .toString("base64url"),
    );
    const jwk = { kty: "EC", crv: "P-256", d: privateKey, x: x as string, y: y as string };
    const curve = { name: "ECDSA", namedCurve: "P-256" };
    // Refused if they do not belong together.
    await expect(
      crypto.subtle.importKey("jwk", jwk, curve, false, ["sign"]),
    ).resolves.toBeDefined();
  });

  it("those that are given count, and are not written down", async () => {
    const pair = await generateVapidKeys();
    const mine = { GATEWAY_SECRET_KEY: "11".repeat(32), VAPID_PUBLIC_KEY: pair.publicKey };
    expect(() => load(mine)).toThrow("VAPID_PRIVATE_KEY is required");
    const all = { ...mine, VAPID_PRIVATE_KEY: pair.privateKey };
    const c = load(all);
    expect(c.vapid.publicKey).toBe(pair.publicKey);
    expect(c.pubkey).toBe(getPublicKey(new Uint8Array(32).fill(17)));
    expect(readFileSync(file(), "utf8")).not.toMatch(new RegExp(`${pair.privateKey}|1111`));
    rmSync(file());
    load({ ...all, LOG_SALT: "a salt for this test only" });
    expect(existsSync(file())).toBe(false);
  });

  it("a volume that cannot be written to stops the start, with what to do", () => {
    chmodSync(dir, 0o500);
    expect(() => load()).toThrow("has to belong to the user it runs as");
  });

  it("are made for this mode only: whoever serves others has to know them", () => {
    const others = env({ MODE: "", OWNER: "", ATTACHED_RELAYS: "wss://relay.example.com" });
    expect(() => loadConfig(withOwnKeys(others))).toThrow("GATEWAY_SECRET_KEY is required");
    expect(existsSync(file())).toBe(false);
    writeFileSync(file(), "GATEWAY_SECRET_KEY=\n");
    expect(() => loadConfig(withOwnKeys(others))).toThrow("GATEWAY_SECRET_KEY is required");
  });
});
