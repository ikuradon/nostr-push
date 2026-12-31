/**
 * Muted words, hashtags and conversations (NIP-51, GUIDE §1.3). Muted people are compared where
 * the push is decided (`intake.ts`): every category has them, a direct message too.
 *
 * Whoever sends the post and whoever mutes the words can be the same person with bad intentions,
 * registered many times over. So what depends on the post is made once for each post, and what a
 * registration adds is bounded, whatever its list and the post hold.
 */
import {
  KIND,
  type Mutes,
  type NostrEvent,
  previewLine,
  SHORT_REFERENCES,
  tagValues,
  ZAP_REQUEST,
} from "@nostr-push/protocol";

/** Longer words of a list are passed over; a registration's own are refused. */
export const MAX_MUTED_WORD = 100;
/** The same once folded, in UTF-16 units: folding makes up to 18 characters of one. */
const MAX_FOLDED = 2 * MAX_MUTED_WORD;
/** All words of a registration together, folded; its hashtags too. */
const MAX_FOLDED_IN_ALL = 65536;

/** How much of a post is searched, and of what folding made of it. */
const READ_AT_MOST = 16384;

/**
 * For comparing without regard to case or width: NFKC, then upper and lower case, which also
 * makes `ß` and `SS` the same. A Greek sigma has two small forms, of which one is kept.
 */
const fold = (text: string): string =>
  text.normalize("NFKC").toUpperCase().toLowerCase().replaceAll("ς", "σ");

/**
 * The words or hashtags that count, folded: each has 1 to `MAX_MUTED_WORD` characters, not only
 * space. `problem` is what a registration's own are refused for.
 */
export const foldWords = (
  words: string[],
): { folded: string[]; problem?: "bad_request" | "too_many" } => {
  const folded: string[] = [];
  let problem: "bad_request" | undefined;
  let left = MAX_FOLDED_IN_ALL;
  for (const word of words) {
    const short = word.length <= 2 * MAX_MUTED_WORD && [...word].length <= MAX_MUTED_WORD;
    const it = short && word.trim() !== "" ? fold(word) : "";
    // What is passed over counts too: folding it is the work.
    left -= it.length;
    if (left < 0) {
      return { folded, problem: "too_many" };
    }
    if (it !== "" && it.length <= MAX_FOLDED) {
      folded.push(it);
    } else {
      problem = "bad_request";
    }
  }
  return { folded, ...(problem ? { problem } : {}) };
};

/** `make` once for each event, however many registrations it names. */
export const oncePerEvent = <T>(make: (e: NostrEvent) => T): ((e: NostrEvent) => T) => {
  const made = new WeakMap<NostrEvent, { it: T }>();
  return (e) => {
    const known = made.get(e) ?? { it: make(e) };
    made.set(e, known);
    return known.it;
  };
};

/** The kinds whose content is words of the sender: that of a repost is another post's JSON. */
const SPOKEN: readonly number[] = [
  KIND.note,
  KIND.comment,
  KIND.longForm,
  KIND.reaction,
  ZAP_REQUEST,
];

/**
 * The text of a post from each of its places on, as far as a word can reach, in order. Then a
 * word is in the text if the first of them that is not before it begins with it: about 14
 * comparisons, however long the text is and however alike the words are.
 *
 * It is the text as it is read (`previewLine`), so a phrase goes over a line break, but without
 * its references: neither their 60 letters nor their short names are words of the sender.
 */
const places = oncePerEvent((e): string[] => {
  const line = previewLine(e.content.slice(0, READ_AT_MOST)).replace(SHORT_REFERENCES, " ");
  const text = fold(line).slice(0, READ_AT_MOST);
  return Array.from({ length: text.length }, (_, i) => text.slice(i, i + MAX_FOLDED)).sort();
});

const hasWord = (sorted: string[], word: string): boolean => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((sorted[mid] as string) < word) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return sorted[low]?.startsWith(word) === true;
};

const hashtagsOf = oncePerEvent((e) => new Set(foldWords(tagValues(e, "t")).folded));

/**
 * The conversations an event belongs to: itself, the root and the post it answers; for a repost,
 * a reaction or a zap the posts it names. A post it only mentions is not one of them.
 */
const conversations = oncePerEvent((e): string[] => {
  const named = e.tags.filter((t) => t[0] === "e" && t[1]);
  switch (e.kind) {
    case KIND.note: {
      const marked = named.filter((t) => t[3] === "root" || t[3] === "reply");
      // Without markers (the older form of NIP-10) the first is the root and the last the answered.
      const old = named.every((t) => !t[3]) ? [...named.slice(0, 1), ...named.slice(-1)] : [];
      return [e.id, ...[...marked, ...old].map((t) => t[1] as string)];
    }
    case KIND.comment:
      return [e.id, ...e.tags.filter((t) => t[0] === "E" || t[0] === "e").map((t) => t[1] ?? "")];
    case KIND.repost:
    case KIND.genericRepost:
    case KIND.reaction:
    case ZAP_REQUEST:
      return [e.id, ...named.map((t) => t[1] as string)];
    default:
      return [e.id];
  }
});

/**
 * Whether a word, a hashtag or a conversation of `mutes` (the registration's own) or of `list`
 * (the user's public `kind:10000`) mutes a public event, or the request of a zap. At most `maxEntries` of both count, the
 * registration's own first.
 */
export const mutesPost = (
  event: NostrEvent,
  mutes: Mutes,
  list: NostrEvent | undefined,
  maxEntries: number,
): boolean => {
  const entries = [
    ...(mutes.words ?? []).map((word) => ["word", word]),
    ...(mutes.hashtags ?? []).map((tag) => ["t", tag]),
    ...(mutes.threads ?? []).map((id) => ["e", id]),
    ...(list?.tags ?? []).filter(([name]) => name === "word" || name === "t" || name === "e"),
  ].slice(0, maxEntries);
  const of = (name: string) => entries.filter((t) => t[0] === name).map((t) => t[1] ?? "");

  const threads = new Set(of("e"));
  if (threads.size > 0 && conversations(event).some((id) => threads.has(id))) {
    return true;
  }
  if (foldWords(of("t")).folded.some((tag) => hashtagsOf(event).has(tag))) {
    return true;
  }
  return (
    SPOKEN.includes(event.kind) &&
    foldWords(of("word")).folded.some((word) => hasWord(places(event), word))
  );
};
