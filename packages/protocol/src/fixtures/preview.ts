/** What a post says and how a push shows it (GUIDE §1.6), shared by the gateway and the worker. */

/** NIP-19 references to the throwaway test key `alice` and to made-up events. */
export const TEST_REFERENCES = {
  npub: "nostr:npub1lycg5qvjtrp3qjf5f7zl382j9x6nrjz9sdhenvyxq8c3808qxmus6gq266",
  nprofile:
    "nostr:nprofile1qqs0jvy2qxf93scsfy6ylp0cn4fzndf3epzcxmuekzrqrugnhnsrd7gpzamhxue69uhhyetvv9ujuetcv9khqmr99e3k7mgp7ph5g",
  /** The same person, with the relay before the key. */
  nprofileRelayFirst:
    "nostr:nprofile1qythwumn8ghj7un9d3shjtn90psk6urvv5hxxmmdqqs0jvy2qxf93scsfy6ylp0cn4fzndf3epzcxmuekzrqrugnhnsrd7g7mfh8d",
  note: "nostr:note1u8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8ssjpyumj",
  nevent:
    "nostr:nevent1qqswrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rcgpzamhxue69uhhyetvv9ujuetcv9khqmr99e3k7mge3cqne",
  naddr:
    "nostr:naddr1qqzksetvd3hsyg8exz9qryjccvgyjdz0shuf653fk5cus3vrd7vmppsp7yfmecpklypsgqqqw5mszq88lx",
} as const;

export interface PreviewCase {
  name: string;
  content: string;
  /** The preview, or `undefined` when nothing is left to show. */
  preview: string | undefined;
}

const R = TEST_REFERENCES;

export const PREVIEW_CASES: PreviewCase[] = [
  {
    name: "lines, tabs and long runs of space become one space",
    content: "  First line\r\n\r\n\tsecond\u2028third\u0085fourth     fifth \n",
    preview: "First line second third fourth fifth",
  },
  {
    name: "control characters and those that turn the direction are taken out",
    content: "\u200fsee \u202egnp.exe\u202c\u0000 and \u2067this\u2069\u001b[31m",
    preview: "see gnp.exe and this[31m",
  },
  {
    name: "joined emoji, joiners of a script and a wide space stay",
    content: "👩‍💻 می‌خواهم 今日は　晴れ",
    preview: "👩‍💻 می‌خواهم 今日は　晴れ",
  },
  {
    name: "a person is named by the letters of their npub, however they are referred to",
    content: `${R.npub}, @${R.nprofile} and ${R.nprofileRelayFirst}さん`,
    preview: "@npub1lyc…, @npub1lyc… and @npub1lyc…さん",
  },
  {
    name: "a post is shortened too",
    content: `see ${R.note} ${R.nevent}\n${R.naddr}`,
    preview: "see note1u8s… nevent1qqs… naddr1qqz…",
  },
  {
    name: "what is no reference stays",
    content: `nostr:npub1abc https://example.com/${R.npub.slice("nostr:".length)}`,
    preview: `nostr:npub1abc https://example.com/${R.npub.slice("nostr:".length)}`,
  },
  {
    name: "a reference is shortened before the text is cut",
    content: `${"a ".repeat(120)}${R.npub} thank you`,
    preview: `${"a ".repeat(120)}@npub1lyc… thank you`,
  },
  {
    name: "the cut never goes through a reference",
    content: `${"x".repeat(274)} ${R.npub} thank you`,
    preview: "x".repeat(274),
  },
  {
    name: "the cut never goes through a character",
    content: `${"x".repeat(278)}👩‍💻 thank you`,
    preview: "x".repeat(278),
  },
  {
    name: "nothing left to show",
    content: "\u202e\n\u0000 ",
    preview: undefined,
  },
];
