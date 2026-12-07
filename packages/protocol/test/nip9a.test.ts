import { describe, expect, it } from "vitest";
import { challengeVectors, nip11Vectors } from "../src/fixtures/index.ts";
import { answerChallenge, MAX_CHALLENGE_BYTES, NIP9A_REVISION, supports9a } from "../src/index.ts";

describe("supports9a", () => {
  for (const v of nip11Vectors) {
    it(v.name, () => {
      expect(supports9a(v.doc)).toBe(v.supports9a);
    });
  }
});

describe("answerChallenge", () => {
  for (const v of challengeVectors) {
    it(v.name, () => {
      const answer = answerChallenge(new URL(v.url).search);
      expect(answer.status).toBe(v.status);
      if (v.status === 200) {
        expect(answer).toEqual({ status: 200, body: v.body });
      }
    });
  }

  it("accepts the query with or without the leading ?", () => {
    expect(answerChallenge("challenge=abc")).toEqual({ status: 200, body: "abc" });
    expect(answerChallenge("?challenge=abc")).toEqual({ status: 200, body: "abc" });
  });

  it("measures the bound in UTF-8 bytes after decoding", () => {
    const ok = "%C3%A9".repeat(MAX_CHALLENGE_BYTES / 2);
    expect(answerChallenge(`challenge=${ok}`).status).toBe(200);
    expect(answerChallenge(`challenge=${ok}z`).status).toBe(400);
  });

  it("pins the 9A revision", () => {
    expect(NIP9A_REVISION).toBe("8034a82");
  });
});
