import { describe, expect, it } from "vitest";
import { CLASSIFICATION_CASES, CLASSIFY_KEYS, PREVIEW_CASES } from "../src/fixtures/index.ts";
import { classifyEvent, kindMatchesCategory, previewText } from "../src/index.ts";

describe("classification fixture (GUIDE §1.3)", () => {
  for (const c of CLASSIFICATION_CASES) {
    it(c.name, () => {
      const e = { pubkey: CLASSIFY_KEYS.X, kind: c.kind, tags: c.tags, content: c.content ?? "" };
      expect(classifyEvent(e, CLASSIFY_KEYS.A)).toBe(c.expected.A);
      expect(classifyEvent(e, CLASSIFY_KEYS.B)).toBe(c.expected.B);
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
  it("treats reply and mention as one class", () => {
    expect(kindMatchesCategory(30023, "reply")).toBe(true);
    expect(kindMatchesCategory(1111, "mention")).toBe(true);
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
