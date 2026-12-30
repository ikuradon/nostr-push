/**
 * Muted words, hashtags and conversations (NIP-51, GUIDE §1.3). Muted people are compared where
 * the push is decided (`intake.ts`): every category has them, a direct message too.
 */
import { KIND, type Mutes, type NostrEvent, previewLine } from "@nostr-push/protocol";

/** Longer words of a list are passed over; a registration's own are refused. */
export const MAX_MUTED_WORD = 100;

/** How much of a post is searched, and of what folding made of it (one letter can become 18). */
const READ_AT_MOST = 65536;

/** Whether a muted word can count: 1 to `MAX_MUTED_WORD` characters, not only space. */
export const isMutableWord = (word: string): boolean =>
  word.trim() !== "" && [...word.slice(0, 2 * MAX_MUTED_WORD + 1)].length <= MAX_MUTED_WORD;

/**
 * For comparing without regard to case or width: NFKC, then upper and lower case, which also
 * makes `ß` and `SS` the same. A Greek sigma has two small forms, of which one is kept.
 */
const fold = (text: string): string =>
  text.normalize("NFKC").toUpperCase().toLowerCase().replaceAll("ς", "σ");

/** The kinds whose content is words of the sender: that of a repost is another post's JSON. */
const SPOKEN: readonly number[] = [KIND.note, KIND.comment, KIND.longForm, KIND.reaction];

/**
 * Whether one of `words` is in `text`: one pass, however many words there are, because whoever
 * sends the post and whoever mutes the words can be the same person with bad intentions.
 */
const hasWord = (text: string, words: string[]): boolean => {
  // Sorted, without those that begin with another one of them: then the only word that can start
  // at a place is the last one that is not after the text from there on.
  const sorted: string[] = [];
  for (const word of words.sort()) {
    const last = sorted.at(-1);
    if (last === undefined || !word.startsWith(last)) {
      sorted.push(word);
    }
  }
  const longest = sorted.reduce((n, word) => Math.max(n, word.length), 0);
  for (let i = 0; i < text.length; i++) {
    const here = text.slice(i, i + longest);
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((sorted[mid] as string) <= here) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    if (low > 0 && here.startsWith(sorted[low - 1] as string)) {
      return true;
    }
  }
  return false;
};

/**
 * The conversations an event belongs to: itself, the root and the post it answers; for a repost
 * or a reaction the posts it names. A post it only mentions is not one of them.
 */
const conversations = (e: NostrEvent): string[] => {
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
      return [e.id, ...named.map((t) => t[1] as string)];
    default:
      return [e.id];
  }
};

/**
 * Whether a word, a hashtag or a conversation of `mutes` (the registration's own) or of `list`
 * (the user's public `kind:10000`) mutes a public event. At most `maxEntries` of both count, the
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
  const hashtags = new Set(of("t").map(fold));
  if (hashtags.size > 0 && event.tags.some((t) => t[0] === "t" && hashtags.has(fold(t[1] ?? "")))) {
    return true;
  }
  const words = of("word").filter(isMutableWord).map(fold);
  if (words.length === 0 || !SPOKEN.includes(event.kind)) {
    return false;
  }
  // As the text is read (`previewLine`): a phrase goes over a line break, and the 60 letters of
  // a reference are no words.
  const text = fold(previewLine(event.content.slice(0, READ_AT_MOST)));
  return hasWord(text.slice(0, READ_AT_MOST), words);
};
