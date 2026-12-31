/**
 * The kinds of `post` (NIP-WP "Posts of chosen people"), whose events need not name the user. They stand
 * apart from `CATEGORY_KINDS`, so that no bundle carries them that has no use for them.
 */
import { KIND } from "./constants.ts";

/** What somebody posts anew, and with it what they answer and repost, for whoever asked for that too. */
export const POST_KINDS: readonly number[] = [KIND.note, KIND.longForm];
export const ALL_POST_KINDS: readonly number[] = [
  KIND.note,
  KIND.repost,
  KIND.genericRepost,
  KIND.comment,
  KIND.longForm,
];
