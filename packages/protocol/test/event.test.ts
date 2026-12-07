import { describe, expect, it } from "vitest";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "../src/fixtures/index.ts";
import { finalizeEvent, getEventHash, isProtected, verifyEvent } from "../src/index.ts";

describe("events", () => {
  it("knows the well-known pubkeys of the throwaway keys", () => {
    expect(TEST_PUBKEYS.bridge).toBe(
      "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    );
    expect(TEST_PUBKEYS.recipient).toBe(
      "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    );
  });

  it("signs and verifies", () => {
    const e = finalizeEvent(
      { kind: 1, created_at: 1700000000, tags: [["p", TEST_PUBKEYS.bob]], content: 'hi\n"x"' },
      TEST_SECRET_KEYS.alice,
    );
    expect(e.pubkey).toBe(TEST_PUBKEYS.alice);
    expect(getEventHash(e)).toBe(e.id);
    expect(verifyEvent(e)).toBe(true);
    expect(verifyEvent({ ...e, content: "changed" })).toBe(false);
    expect(verifyEvent({ ...e, sig: "0".repeat(128) })).toBe(false);
    expect(verifyEvent({ ...e, id: e.id.toUpperCase() })).toBe(false);
    expect(verifyEvent(null)).toBe(false);
  });

  it("detects NIP-70 protected events", () => {
    expect(isProtected({ tags: [["-"]] })).toBe(true);
    expect(isProtected({ tags: [["p", "x"]] })).toBe(false);
  });
});
