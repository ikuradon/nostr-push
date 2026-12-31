/** `OWNER_KEY_FILE`: who can read it, and where the key is never found (GUIDE §1.15). */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  isEventShape,
  unixNow,
} from "@nostr-push/protocol";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { nip19 } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { ownerSigner } from "../src/owner-key.ts";
import { note, waitFor } from "./support/harness.ts";
import { listOf, on, outsideWorld } from "./support/outside.ts";
import { MadeUpSigner } from "./support/signer.ts";

const world = outsideWorld();
const sk = generateSecretKey();
const pk = getPublicKey(sk);
const nsec = nip19.nsecEncode(sk);
const hex = Buffer.from(sk).toString("hex");

const file = (text: string, mode = 0o400): string => {
  const path = join(world.h.dir, `key${world.next()}`);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, mode);
  return path;
};
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return inspect(e);
  }
  throw new Error("it was taken");
};

describe("the owner's key file", () => {
  it("holds an nsec or hex, for its reader alone", async () => {
    for (const text of [`${nsec}\n`, hex, hex.toUpperCase()]) {
      const signer = ownerSigner(file(text), pk);
      const event = await signer.signIn("wss://relay.example.com/", "c1");
      expect(isEventShape(event) && event.pubkey).toBe(pk);
    }
    for (const mode of [0o440, 0o404, 0o644, 0o660]) {
      expect(refusal(() => ownerSigner(file(nsec, mode), pk))).toContain("can be read by others");
    }
  });

  it("anything else stops the start, and no error repeats what stood there", () => {
    const other = nip19.nsecEncode(generateSecretKey());
    const typo = `${nsec.slice(0, -1)}${nsec.endsWith("q") ? "p" : "q"}`;
    for (const [path, message] of [
      [file(other), "somebody else than OWNER"],
      [file(typo), "holds no secret key"],
      [file(nip19.npubEncode(pk)), "holds no secret key"],
      [file("00".repeat(32)), "somebody else than OWNER"],
      [file(`${nsec}\n${"x".repeat(300)}`), "a key and nothing else"],
      [world.h.dir, "a key and nothing else"],
      [nsec, "never the key"],
      [hex, "never the key"],
    ] as const) {
      const said = refusal(() => ownerSigner(path, pk));
      expect(said).toContain(message);
      for (const key of [nsec, other, typo, hex]) {
        expect(said).not.toContain(key.slice(6, 30));
      }
    }
  });

  it("is not taken beside a signer, or without the mode", async () => {
    const vapid = await generateVapidKeys();
    const env = {
      MODE: "personal",
      OWNER: nip19.npubEncode(pk),
      OWNER_KEY_FILE: file(nsec),
      GATEWAY_ORIGIN: "https://push.example.com",
      GATEWAY_SECRET_KEY: "11".repeat(32),
      OPERATOR_CONTACT: "mailto:admin@example.com",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:admin@example.com",
      LOG_SALT: "a salt for this test only",
      DB_PATH: ":memory:",
    };
    const config = loadConfig(env);
    expect(inspect(config, { depth: 9, showHidden: true })).not.toMatch(
      new RegExp(`${nsec}|${hex}`),
    );
    expect(refusal(() => new Gateway(config, { signer: new MadeUpSigner(sk) }))).toContain(
      "both given",
    );
    expect(refusal(() => loadConfig({ ...env, MODE: "", OWNER: "" }))).toContain(
      "OWNER_KEY_FILE needs MODE=personal",
    );
  });

  it("signs in and nothing else: the key is in no log, no answer, no metric and not in the database", async () => {
    const { h } = world;
    const r = await world.relay();
    await h.start(on({ owner: pk, ownerKeyFile: file(nsec) }));
    const device = await h.push.device("phone");
    const s = await h.subscribe(sk, device, {
      preferences: { categories: ["dm"], public_mute_list: false },
      relays: { dm_relays: true },
      lists: [listOf(sk, [r], unixNow(), 10050)],
    });
    const answers = () => h.bearer(s.token, "GET", `/subscriptions/${s.id}/relays`);
    await waitFor(async () => JSON.stringify((await answers()).body).includes("quiet"));
    const message = finalizeEvent(
      { kind: 1059, created_at: unixNow() - 100, tags: [["p", pk]], content: "sealed" },
      generateSecretKey(),
    );
    r.publish(message);
    await waitFor(() => h.push.for("phone").length === 1);
    r.publish(note(generateSecretKey(), [["p", pk]]));
    expect(r.authEvents.map((e) => [e.kind, e.pubkey])).toEqual([[22242, pk]]);
    const said = [
      h.logs.join("\n"),
      h.gateway.metricsText(),
      JSON.stringify([(await answers()).body, h.gateway.metadata(), h.gateway.health()]),
      inspect(h.gateway, { depth: 6, showHidden: true }),
    ];
    await h.gateway.stop();
    for (const f of [h.dbPath, `${h.dbPath}-wal`]) {
      try {
        said.push(readFileSync(f, "latin1"));
      } catch {
        // No write-ahead log any more.
      }
    }
    expect(said.length).toBeGreaterThan(4);
    const raw = Buffer.from(sk).toString("latin1");
    for (const text of said) {
      for (const key of [nsec, hex, raw]) {
        expect(text.includes(key)).toBe(false);
      }
      // As an array would be printed.
      expect(text.replace(/\s/g, "").includes(sk.slice(0, 8).join(","))).toBe(false);
    }
  });
});
