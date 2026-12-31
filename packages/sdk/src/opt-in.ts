/**
 * Categories a gateway gives only to a client that names them (`opt_in_categories`, NIP-WP): `zap`,
 * `quote` and `post`. A module of its own, so that a site that does not ask for them carries nothing
 * of it.
 */
import {
  type AuthorsBody,
  type GatewayMetadata,
  isEventShape,
  type NostrEvent,
  OPT_IN_CATEGORIES,
  type OptInCategory,
  postType,
  tryNormalizeRelayUrl,
} from "@nostr-push/protocol";
import type { NotificationRouting } from "@nostr-push/sw/store";
import type { CallOptions, NostrPushClient } from "./client.ts";
import { NostrPushError } from "./errors.ts";
import type { TapCheckFailure, TapCheckResult } from "./tap.ts";
import { checkEvent, copyEvent, type Verifier } from "./verifier.ts";

export type { AuthorsBody, OptInCategory } from "@nostr-push/protocol";

/**
 * Which of `zap`, `quote` and `post` the gateway gives to a client that names them. Show a switch for
 * these only, off until the user turns it on, and name them in `categories` only where they are
 * offered: the gateway refuses the others. (One that stands in `preferences.categories` as well, as
 * an earlier draft had `zap`, is an ordinary category there.)
 */
export const optInOffered = ({
  preferences: p,
}: Pick<GatewayMetadata, "preferences">): OptInCategory[] =>
  OPT_IN_CATEGORIES.filter((c) => p.opt_in_categories?.includes(c) && !p.categories.includes(c));

/**
 * Whose new posts ring, for a subscription that has `post` on: replaces the whole list, with the
 * subscription's own token, so without the signer. Send it again after every create.
 *
 * Before the user turns `post` on, tell them that the operator of the gateway learns whom they want
 * to hear of, and relays that somebody at this gateway does. A gateway that does not offer it is not asked (`400 preference`, as it would answer
 * while `post` is off): one that does not know the path says `404`, which reads as if the
 * subscription were gone.
 */
export const updateAuthors = async (
  client: NostrPushClient,
  id: string,
  list: AuthorsBody,
  opts: CallOptions = {},
): Promise<void> => {
  if (!optInOffered(await client.metadata(false, opts)).includes("post")) {
    throw new NostrPushError(400, { error: "preference" });
  }
  const token = (await client.record(id, opts))?.token;
  if (!token) {
    throw new Error("no local token for this subscription");
  }
  await client.request(
    "PUT",
    `${await client.api(opts)}/subscriptions/${encodeURIComponent(id)}/authors`,
    { type: "bearer", token },
    // Only what the call takes: an app's object may say more about these people.
    { authors: list.authors, replies: list.replies, reposts: list.reposts },
    opts,
  );
};

/**
 * `checkTappedEvent` for a notification of category `post`. Its event does not name the user, so
 * its author has to be on the list instead (`recipient` otherwise). `verify` is your library's check
 * of a signature, or `verifyEvent` of `@nostr-push/sdk/verify`.
 */
export const checkTappedPost = async (
  routing: Pick<NotificationRouting, "id" | "kind">,
  given: NostrEvent,
  opts: {
    fetchedFrom: string;
    approvedRelays: readonly string[];
    authors: readonly string[];
    verify: Verifier;
  },
): Promise<TapCheckResult> => {
  // A copy, as in `checkTappedEvent`: what is checked after the verifier cannot change meanwhile.
  const event = isEventShape(given) ? copyEvent(given) : given;
  const authors = [...opts.authors];
  const from = tryNormalizeRelayUrl(opts.fetchedFrom);
  const failed = (reason: TapCheckFailure): TapCheckResult => ({ ok: false, reason });
  if (!from || !opts.approvedRelays.some((r) => tryNormalizeRelayUrl(r) === from)) {
    return failed("relay");
  }
  if (!routing.id || event.id !== routing.id) {
    return failed("id");
  }
  if (!(await checkEvent(opts.verify, event))) {
    return failed("signature");
  }
  if (!authors.includes(event.pubkey)) {
    return failed("recipient");
  }
  if (routing.kind !== undefined && routing.kind !== event.kind) {
    return failed("kind");
  }
  return postType(event) ? { ok: true } : failed("category");
};
