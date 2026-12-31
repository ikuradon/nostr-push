/**
 * Category classification (NIP-WP "Preferences") with the reference rules of GUIDE §1.3 for
 * reply, mention and quote. The NIP leaves these to each gateway; clients check only the
 * kind class (the three count as one).
 */
import { CATEGORY_KINDS, type Category, KIND } from "./constants.ts";
import type { NostrEvent } from "./event.ts";

type TaggedEvent = Pick<NostrEvent, "pubkey" | "kind" | "tags">;

/** The content with which a reaction is a dislike (NIP-25). */
const DISLIKE = "-";

const pTags = (e: TaggedEvent, name = "p"): string[] =>
  e.tags.filter((t) => t[0] === name && typeof t[1] === "string").map((t) => t[1] as string);

/** Parent reference and author hint of a kind:1 per NIP-10 (GUIDE §1.3 step 1). */
const kind1Parent = (e: TaggedEvent): { hint: string | undefined } | undefined => {
  const es = e.tags.filter((t) => t[0] === "e" && typeof t[1] === "string");
  if (es.length === 0) {
    return undefined;
  }
  const marked = (m: string) => es.find((t) => t[3] === m);
  const parent =
    marked("reply") ?? marked("root") ?? (es.every((t) => !t[3]) ? es[es.length - 1] : undefined);
  if (!parent) {
    return undefined;
  }
  return { hint: parent[4] || undefined };
};

/** Parent reference of a kind:1111 per NIP-22: lowercase `e`, else lowercase `a`. */
const kind1111Parent = (e: TaggedEvent): { hint: string | undefined } | undefined => {
  const eTag = e.tags.find((t) => t[0] === "e" && typeof t[1] === "string");
  if (eTag) {
    return { hint: eTag[3] || undefined };
  }
  const aTag = e.tags.find((t) => t[0] === "a" && typeof t[1] === "string");
  if (aTag) {
    const pk = (aTag[1] as string).split(":")[1];
    return { hint: pk || undefined };
  }
  return undefined;
};

const replyOrMention = (
  e: TaggedEvent,
  recipient: string,
  parent: { hint: string | undefined } | undefined,
): "reply" | "mention" => {
  if (!parent) {
    return "mention";
  }
  if (parent.hint !== undefined) {
    return parent.hint === recipient ? "reply" : "mention";
  }
  const ps = new Set(pTags(e));
  return ps.size === 1 && ps.has(recipient) ? "reply" : "mention";
};

/** Whether a `q` tag (NIP-18) names a post of `recipient`, as far as the tags say. */
const quotes = (e: TaggedEvent, recipient: string): boolean =>
  e.tags.some((t) => {
    if (t[0] !== "q" || !t[1]) {
      return false;
    }
    // An address (`kind:pubkey:d`) says itself whose it is.
    const author = t[1].split(":")[1] || t[3];
    return author ? author === recipient : pTags(e).every((p) => p === recipient);
  });

/**
 * The category an event has for `recipient`, or `undefined` if it is no candidate.
 * Events authored by the recipient never notify. Zap receipts are returned as `zap`
 * candidates; full NIP-57 validation is the caller's job, and so is the look at who sent it. Give the `content` too: without it a
 * dislike cannot be told from a reaction. `on`: the recipient's categories. Only with `quote` among
 * them is a quote one, otherwise it is the mention it is for everybody else.
 */
export const classifyEvent = (
  e: TaggedEvent & Partial<Pick<NostrEvent, "content">>,
  recipient: string,
  on: readonly string[] = [],
): Category | undefined => {
  const category = classify(e, recipient);
  return category === "mention" && on.includes("quote") && quotes(e, recipient)
    ? "quote"
    : category;
};

const classify = (
  e: TaggedEvent & Partial<Pick<NostrEvent, "content">>,
  recipient: string,
): Category | undefined => {
  // Who signed a receipt is a server, which can be the recipient's own. Who sent the zap it says inside.
  if (e.pubkey === recipient && e.kind !== KIND.zapReceipt) {
    return undefined;
  }
  const ps = pTags(e);
  if (!ps.includes(recipient)) {
    return undefined;
  }
  switch (e.kind) {
    case KIND.sealedGiftWrap:
    case KIND.dm:
      return "dm";
    case KIND.repost:
    case KIND.genericRepost:
      return "repost";
    case KIND.reaction:
      return ps[ps.length - 1] === recipient && e.content !== DISLIKE ? "reaction" : undefined;
    case KIND.zapReceipt:
      return "zap";
    case KIND.longForm:
      return "mention";
    case KIND.note:
      return replyOrMention(e, recipient, kind1Parent(e));
    case KIND.comment:
      return replyOrMention(e, recipient, kind1111Parent(e));
    default:
      return undefined;
  }
};

/**
 * What an event is as a post of its author (`post`, NIP-WP "Posts of chosen people"), whoever it
 * names: something new, an answer to somebody or a repost. `undefined`: nothing of that kind.
 */
export const postType = (e: TaggedEvent): "new" | "answer" | "repost" | undefined => {
  switch (e.kind) {
    case KIND.note:
      return kind1Parent(e) ? "answer" : "new";
    case KIND.longForm:
      return "new";
    case KIND.comment:
      return "answer";
    case KIND.repost:
    case KIND.genericRepost:
      return "repost";
    default:
      return undefined;
  }
};

/** Client-side check after fetching: does `kind` belong to `category` (reply ≡ mention ≡ quote)? */
export const kindMatchesCategory = (kind: number, category: string): boolean => {
  const kinds: Record<string, readonly number[] | undefined> = CATEGORY_KINDS;
  // A mention can have every kind that the other two have.
  return kinds[category === "reply" ? "mention" : category]?.includes(kind) ?? false;
};
