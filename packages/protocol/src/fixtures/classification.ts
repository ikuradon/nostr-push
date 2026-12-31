/** GUIDE §1.3 multi-recipient reply/mention/quote fixture, shared by the SDK and the gateway. */
import type { Category } from "../constants.ts";

/** Placeholder ids/pubkeys; classification never verifies them. */
export const CLASSIFY_KEYS = {
  X: "1".repeat(64),
  A: "a".repeat(64),
  B: "b".repeat(64),
  C: "c".repeat(64),
  r: `${"e".repeat(63)}1`,
  q: `${"e".repeat(63)}2`,
} as const;

const { A, B, C, r, q } = CLASSIFY_KEYS;

export interface ClassificationCase {
  name: string;
  kind: number;
  tags: string[][];
  /** The event's content where it decides (absent: any). */
  content?: string;
  expected: { A?: Category; B?: Category };
}

export const CLASSIFICATION_CASES: ClassificationCase[] = [
  {
    name: "marked reply with hint A",
    kind: 1,
    tags: [
      ["e", r, "", "root"],
      ["e", q, "", "reply", A],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "reply", B: "mention" },
  },
  {
    name: "root only with hint B",
    kind: 1,
    tags: [
      ["e", r, "", "root", B],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "mention", B: "reply" },
  },
  {
    name: "marked reply without hint, two p tags",
    kind: 1,
    tags: [
      ["e", q, "", "reply"],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "mention", B: "mention" },
  },
  {
    name: "positional e tags, single p",
    kind: 1,
    tags: [
      ["e", r],
      ["e", q],
      ["p", A],
    ],
    expected: { A: "reply" },
  },
  {
    name: "no e tag",
    kind: 1,
    tags: [
      ["p", A],
      ["p", B],
    ],
    expected: { A: "mention", B: "mention" },
  },
  {
    name: "kind 1111 with lowercase e hint B",
    kind: 1111,
    tags: [
      ["e", q, "", B],
      ["p", B],
      ["p", A],
    ],
    expected: { A: "mention", B: "reply" },
  },
  {
    name: "kind 1111 uppercase P alone is no candidate",
    kind: 1111,
    tags: [
      ["E", r, "", A],
      ["P", A],
      ["e", q, "", B],
      ["p", B],
    ],
    expected: { B: "reply" },
  },
  {
    name: "kind 30023 is always mention",
    kind: 30023,
    tags: [["p", A]],
    expected: { A: "mention" },
  },
  {
    name: "reaction only for last p",
    kind: 7,
    tags: [
      ["e", q],
      ["p", A],
      ["p", B],
    ],
    expected: { B: "reaction" },
  },
  {
    name: "a dislike is no category",
    kind: 7,
    tags: [
      ["e", q],
      ["p", A],
    ],
    content: "-",
    expected: {},
  },
  {
    name: "an empty reaction is a like",
    kind: 7,
    tags: [
      ["e", q],
      ["p", A],
    ],
    content: "",
    expected: { A: "reaction" },
  },
  {
    name: "a reply that says only - is a reply",
    kind: 1,
    tags: [
      ["e", r, "", "root", A],
      ["p", A],
    ],
    content: "-",
    expected: { A: "reply" },
  },
  {
    name: "gift wrap",
    kind: 1059,
    tags: [["p", A]],
    expected: { A: "dm" },
  },
  {
    name: "repost",
    kind: 6,
    tags: [
      ["e", q],
      ["p", B],
    ],
    expected: { B: "repost" },
  },
];

/**
 * What an event is to somebody who has turned `quote` on. To everybody else a `quote` is the
 * `mention` it was before there was the category.
 */
export const QUOTE_CASES: ClassificationCase[] = [
  {
    name: "a quote of A",
    kind: 1,
    tags: [
      ["q", q, "", A],
      ["p", A],
    ],
    expected: { A: "quote" },
  },
  {
    name: "a quote of an article of A",
    kind: 1,
    tags: [
      ["q", `30023:${A}:d`],
      ["p", A],
    ],
    expected: { A: "quote" },
  },
  {
    name: "a quote of A that also names B",
    kind: 1,
    tags: [
      ["q", q, "", A],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "quote", B: "mention" },
  },
  {
    name: "a quote without an author, single p",
    kind: 1,
    tags: [
      ["q", q],
      ["p", A],
    ],
    expected: { A: "quote" },
  },
  {
    name: "a quote without an author, two p tags",
    kind: 1,
    tags: [
      ["q", q],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "mention", B: "mention" },
  },
  {
    name: "a quote of C that names A",
    kind: 1,
    tags: [
      ["q", q, "", C],
      ["p", A],
    ],
    expected: { A: "mention" },
  },
  {
    name: "an answer to A that also quotes A",
    kind: 1,
    tags: [
      ["e", r, "", "root", A],
      ["q", q, "", A],
      ["p", A],
    ],
    expected: { A: "reply" },
  },
  {
    name: "an answer to B that quotes A",
    kind: 1,
    tags: [
      ["e", r, "", "root", B],
      ["q", q, "", A],
      ["p", A],
      ["p", B],
    ],
    expected: { A: "quote", B: "reply" },
  },
  {
    name: "a quote of A without a p tag is no candidate",
    kind: 1,
    tags: [["q", q, "", A]],
    expected: {},
  },
  {
    name: "a quote of A among other quotes",
    kind: 30023,
    tags: [
      ["q", r, "", C],
      ["q", q, "", A],
      ["p", C],
      ["p", A],
    ],
    expected: { A: "quote" },
  },
  {
    name: "a repost with a q tag is a repost",
    kind: 6,
    tags: [
      ["e", q],
      ["q", q, "", A],
      ["p", A],
    ],
    expected: { A: "repost" },
  },
];
