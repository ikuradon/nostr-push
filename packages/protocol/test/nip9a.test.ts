import { describe, expect, it } from "vitest";
import {
  callbackVectors,
  challengeVectors,
  localChallengeVectors,
  nip11Vectors,
} from "../src/fixtures/index.ts";
import {
  answerChallenge,
  isCallbackUrl,
  MAX_CHALLENGE_BYTES,
  NIP9A_REVISION,
  supports9a,
} from "../src/index.ts";

describe("supports9a", () => {
  for (const v of nip11Vectors) {
    it(v.name, () => {
      expect(supports9a(v.doc)).toBe(v.supports9a);
    });
  }
});

describe("callback URL form", () => {
  for (const v of callbackVectors) {
    it(v.name, () => {
      expect(isCallbackUrl(v.callback)).toBe(v.valid);
      if (v.valid) {
        const get = `${v.callback}?challenge=${encodeURIComponent(v.challenge as string)}`;
        expect(get).toBe(v.get);
        expect(answerChallenge(new URL(get).search)).toEqual({ status: 200, body: v.challenge });
      }
    });
  }
});

it("isCallbackUrl refuses userinfo (local policy)", () => {
  expect(isCallbackUrl("https://u:p@push.example.com/v1/9a/x")).toBe(false);
});

describe("answerChallenge", () => {
  for (const [kind, vectors] of [
    ["portable", challengeVectors],
    ["local policy", localChallengeVectors],
  ] as const) {
    for (const v of vectors) {
      it(`${kind}: ${v.name}`, () => {
        const answer = answerChallenge(new URL(v.url).search);
        expect(answer).toEqual(v.status === 200 ? { status: 200, body: v.body } : { status: 400 });
      });
    }
  }

  it("portable vectors stay within the local bound", () => {
    for (const v of challengeVectors) {
      expect(new TextEncoder().encode(v.body).length).toBeLessThanOrEqual(MAX_CHALLENGE_BYTES);
    }
  });

  it("accepts the query with or without the leading ?", () => {
    expect(answerChallenge("challenge=abc")).toEqual({ status: 200, body: "abc" });
    expect(answerChallenge("?challenge=abc")).toEqual({ status: 200, body: "abc" });
  });

  it("is bounded at exactly MAX_CHALLENGE_BYTES", () => {
    expect(MAX_CHALLENGE_BYTES).toBe(4096);
    expect(answerChallenge(`challenge=${"a".repeat(4096)}`).status).toBe(200);
    expect(answerChallenge(`challenge=${"a".repeat(4097)}`).status).toBe(400);
  });

  it("pins the 9A revision", () => {
    expect(NIP9A_REVISION).toBe("8034a82");
  });
});
