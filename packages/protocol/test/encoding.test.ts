import { describe, expect, it } from "vitest";
import {
  base64Decode,
  base64Encode,
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  canonicalBase64url,
  hexToBytes,
  isLowerHex,
  randomId,
  utf8Encode,
} from "../src/index.ts";

describe("encoding", () => {
  it("round-trips base64url without padding", () => {
    for (let n = 0; n < 40; n++) {
      const b = new Uint8Array(n).map((_, i) => (i * 37 + n) & 255);
      const s = base64urlEncode(b);
      expect(s).not.toContain("=");
      expect(base64urlDecode(s)).toEqual(b);
      expect(Buffer.from(b).toString("base64url")).toBe(s);
    }
  });

  it("matches Node's standard base64", () => {
    const b = utf8Encode("nostr push ✓");
    expect(base64Encode(b)).toBe(Buffer.from(b).toString("base64"));
    expect(base64Decode(base64Encode(b))).toEqual(b);
  });

  it("canonicalises padded base64url", () => {
    expect(canonicalBase64url("BTBZMqHH6r4Tts7J_aSIgg==")).toBe("BTBZMqHH6r4Tts7J_aSIgg");
  });

  it("rejects invalid base64url", () => {
    expect(() => base64urlDecode("ab+c")).toThrow();
    expect(() => base64urlDecode("a")).toThrow();
  });

  it("accepts lowercase hex only", () => {
    expect(bytesToHex(hexToBytes("00ff10"))).toBe("00ff10");
    expect(() => hexToBytes("00FF")).toThrow();
    expect(isLowerHex("ab".repeat(32), 32)).toBe(true);
    expect(isLowerHex("AB".repeat(32), 32)).toBe(false);
  });

  it("random ids carry 128 bits", () => {
    expect(randomId().length).toBe(22);
    expect(randomId()).not.toBe(randomId());
  });
});
