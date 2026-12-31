/**
 * The text of a push `preview` (GUIDE §1.6). Dependency-free: the Service Worker runs
 * `previewLine` over what another gateway sent.
 */
import { KIND, PREVIEW_MAX_CODE_POINTS, ZAP_REQUEST } from "./constants.ts";
import type { NostrEvent } from "./event.ts";

/**
 * Control characters and those that turn the direction of writing. Not the joiners: emoji and
 * several scripts fall apart without them.
 */
const TAKEN_OUT = /(?![\s\u0085])[\p{Cc}\p{Bidi_Control}]/gu;
const SPACE = /[\s\u0085]+/g;
const BREAK = /[\p{Cc}\u2028\u2029]/u;

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/** A NIP-21 reference. An npub or a note has one length, so a word may follow it directly. */
const REFERENCE =
  /@?nostr:(?:(npub|note)1([02-9ac-hj-np-z]{58})|(nprofile|nevent|naddr)1([02-9ac-hj-np-z]{58,}))/g;
/** What `previewLine` makes of them. */
export const SHORT_REFERENCES = /(?:@npub|@nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]{3}…/g;

/**
 * The first letters of the npub inside an nprofile, whose own first letters say only how it is
 * packed: the public key is the entry of type 0 (NIP-19).
 */
const npubLetters = (data: string): string | undefined => {
  const bits = [...data].map((c) => BECH32.indexOf(c).toString(2).padStart(5, "0")).join("");
  const number = (at: number, length: number) => Number.parseInt(bits.slice(at, at + length), 2);
  for (let at = 0; at + 31 <= bits.length; at += 16 + 8 * number(at + 8, 8)) {
    if (number(at, 8) === 0) {
      return [16, 21, 26].map((i) => BECH32[number(at + i, 5)]).join("");
    }
  }
  return undefined;
};

const shorten = (type: string, data: string): string => {
  const letters = type === "nprofile" ? npubLetters(data) : undefined;
  if (letters) {
    return `@npub1${letters}…`;
  }
  return `${type === "npub" || type === "nprofile" ? "@" : ""}${type}1${data.slice(0, 3)}…`;
};

/**
 * `text` as one readable line: no control characters, no change of direction, line breaks and
 * runs of space as one space, and each `nostr:` reference as a short name (`@npub1abc…`) in
 * place of its 60 letters or more. Names are not looked up. A line it made comes back unchanged.
 */
export const previewLine = (text: string): string =>
  text
    .replace(TAKEN_OUT, "")
    .replace(SPACE, (run) => (run.length > 1 || BREAK.test(run) ? " " : run))
    .replace(REFERENCE, (_, a?: string, b?: string, c?: string, d?: string) =>
      shorten((a ?? c) as string, (b ?? d) as string),
    )
    .trim();

/** At most `PREVIEW_MAX_CODE_POINTS`, never through a character as it is read or a reference. */
const cut = (line: string): string => {
  let end = 0;
  let left = PREVIEW_MAX_CODE_POINTS;
  for (const { segment, index } of new Intl.Segmenter().segment(line)) {
    left -= [...segment].length;
    if (left < 0) {
      break;
    }
    end = index + segment.length;
  }
  for (const m of line.matchAll(SHORT_REFERENCES)) {
    if (m.index < end && m.index + m[0].length > end) {
      end = m.index;
    }
  }
  return line.slice(0, end).trimEnd();
};

/** How much of a post is looked at: it can be a megabyte, and is read once for each recipient. */
const READ_AT_MOST = 65536;

const PREVIEW_KINDS: readonly number[] = [KIND.note, KIND.comment, KIND.longForm, ZAP_REQUEST];

/**
 * Plain-text preview (one line, at most 280 code points) for notes and for what somebody wrote with a
 * zap (its request, not the receipt), without `content-warning`, else `undefined`. Callers must also check anonymous readability and NIP-70.
 */
export const previewText = (
  e: Pick<NostrEvent, "kind" | "tags" | "content">,
): string | undefined => {
  if (!PREVIEW_KINDS.includes(e.kind) || e.tags.some((t) => t[0] === "content-warning")) {
    return undefined;
  }
  return cut(previewLine(e.content.slice(0, READ_AT_MOST))) || undefined;
};
