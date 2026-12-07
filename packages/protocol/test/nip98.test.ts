import { describe, expect, it } from "vitest";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "../src/fixtures/index.ts";
import {
  buildNip98Template,
  finalizeEvent,
  type Nip07Signer,
  nip98Header,
  parseNip98Header,
  signNip98,
  verifyNip98,
} from "../src/index.ts";

const signer: Nip07Signer = {
  getPublicKey: async () => TEST_PUBKEYS.alice,
  signEvent: async (t) => finalizeEvent(t, TEST_SECRET_KEYS.alice),
};

const url = "https://push.example.com/v1/subscriptions?x=1";
const body = '{"endpoint":"https://push.example.net/send/abc"}';
const now = 1764720000;

describe("NIP-98", () => {
  it("builds the NIP-WP tags", () => {
    const t = buildNip98Template({ url, method: "post", body }, { now });
    expect(t.kind).toBe(27235);
    expect(t.tags.map((x) => x[0])).toEqual(["u", "method", "payload", "d"]);
    expect(t.tags[1]).toEqual(["method", "POST"]);
    expect((t.tags[3]?.[1] ?? "").length).toBeGreaterThanOrEqual(22);
    expect(buildNip98Template({ url, method: "GET" }).tags.map((x) => x[0])).toEqual([
      "u",
      "method",
      "d",
    ]);
  });

  it("verifies a signed header and enforces single use", async () => {
    const header = await signNip98(signer, { url, method: "POST", body }, { now });
    const seen = new Set<string>();
    const remember = (id: string) => {
      if (seen.has(id)) {
        return true;
      }
      seen.add(id);
      return false;
    };
    const opts = { url, method: "POST", body, now, checkAndRemember: remember };
    expect(await verifyNip98(header, opts)).toMatchObject({ ok: true, pubkey: TEST_PUBKEYS.alice });
    expect(await verifyNip98(header, opts)).toEqual({ ok: false, reason: "replay" });
  });

  it("rejects mismatches", async () => {
    const header = await signNip98(signer, { url, method: "POST", body }, { now });
    expect(await verifyNip98(header, { url, method: "POST", body: `${body} `, now })).toEqual({
      ok: false,
      reason: "payload",
    });
    expect(
      await verifyNip98(header, { url: url.replace("x=1", "x=2"), method: "POST", body, now }),
    ).toEqual({ ok: false, reason: "url" });
    expect(await verifyNip98(header, { url, method: "PUT", body, now })).toEqual({
      ok: false,
      reason: "method",
    });
    expect(await verifyNip98(header, { url, method: "POST", body, now: now + 301 })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(await verifyNip98(undefined, { url, method: "POST", now })).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(await verifyNip98("Nostr !!!", { url, method: "POST", now })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("requires a d tag of at least 64 bits", async () => {
    const t = buildNip98Template({ url, method: "GET" }, { now, d: "short" });
    const header = nip98Header(finalizeEvent(t, TEST_SECRET_KEYS.alice));
    expect(parseNip98Header(header)?.kind).toBe(27235);
    expect(await verifyNip98(header, { url, method: "GET", now })).toEqual({
      ok: false,
      reason: "d",
    });
  });
});
