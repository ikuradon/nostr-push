import { describe, expect, it } from "vitest";
import {
  CLASSIFICATION_CASES,
  CLASSIFY_KEYS,
  PREVIEW_CASES,
  QUOTE_CASES,
} from "../src/fixtures/index.ts";
import { classifyEvent, kindMatchesCategory, previewText } from "../src/index.ts";

describe("classification fixture (GUIDE §1.3)", () => {
  for (const c of CLASSIFICATION_CASES) {
    it(c.name, () => {
      const e = { pubkey: CLASSIFY_KEYS.X, kind: c.kind, tags: c.tags, content: c.content ?? "" };
      expect(classifyEvent(e, CLASSIFY_KEYS.A)).toBe(c.expected.A);
      expect(classifyEvent(e, CLASSIFY_KEYS.B)).toBe(c.expected.B);
    });
  }

  for (const c of QUOTE_CASES) {
    it(`${c.name}, and a mention for whoever has not turned quotes on`, () => {
      const e = { pubkey: CLASSIFY_KEYS.X, kind: c.kind, tags: c.tags };
      for (const who of ["A", "B"] as const) {
        const { [who]: expected } = c.expected;
        expect(classifyEvent(e, CLASSIFY_KEYS[who], ["mention", "quote"])).toBe(expected);
        const before = expected === "quote" ? "mention" : expected;
        expect(classifyEvent(e, CLASSIFY_KEYS[who], ["reply", "mention"])).toBe(before);
        expect(classifyEvent(e, CLASSIFY_KEYS[who])).toBe(before);
      }
    });
  }

  it("never classifies the recipient's own events", () => {
    expect(
      classifyEvent(
        { pubkey: CLASSIFY_KEYS.A, kind: 1, tags: [["p", CLASSIFY_KEYS.A]] },
        CLASSIFY_KEYS.A,
      ),
    ).toBeUndefined();
  });
});

describe("kind class", () => {
  it("treats reply, mention and quote as one class", () => {
    expect(kindMatchesCategory(30023, "reply")).toBe(true);
    expect(kindMatchesCategory(1111, "mention")).toBe(true);
    expect(kindMatchesCategory(1111, "quote")).toBe(true);
    expect(kindMatchesCategory(6, "quote")).toBe(false);
    expect(kindMatchesCategory(7, "reply")).toBe(false);
    expect(kindMatchesCategory(1059, "dm")).toBe(true);
    expect(kindMatchesCategory(1, "bogus")).toBe(false);
  });
});

describe("previewText", () => {
  for (const c of PREVIEW_CASES) {
    it(c.name, () => {
      expect(previewText({ kind: 1, tags: [], content: c.content })).toBe(c.preview);
    });
  }
  it("cuts at 280 code points", () => {
    const content = "😀".repeat(300);
    expect([...(previewText({ kind: 1, tags: [], content }) ?? "")].length).toBe(280);
  });
  it("omits content warnings and non-note kinds", () => {
    expect(
      previewText({ kind: 1, tags: [["content-warning", "x"]], content: "a" }),
    ).toBeUndefined();
    expect(previewText({ kind: 7, tags: [], content: "+" })).toBeUndefined();
  });
});
