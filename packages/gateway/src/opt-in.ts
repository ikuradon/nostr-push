/**
 * The categories a client has to name (`opt_in_categories`, NIP-WP "Preferences"). Which of them this
 * gateway offers is said here and nowhere else: the metadata follow it, and the check of every
 * create and change follows the metadata.
 */
import {
  type Category,
  OPT_IN_CATEGORIES,
  type OptInCategory,
  type Preferences,
} from "@nostr-push/protocol";
import type { GatewayConfig } from "./config.ts";

export type Switches = Pick<GatewayConfig, "zaps" | "posts" | "attachedRelays" | "watchExternal">;

/**
 * Under which settings a category is offered. It gets its entry with the code that judges its events
 * and not before: a client shows a switch for what it finds in the metadata, and one that does nothing
 * looks to its user like posts that nobody writes.
 */
const OFFERED: Record<OptInCategory, (config: Switches) => boolean> = {
  zap: ({ zaps }) => zaps,
  // Judged from the event alone, so there is nothing that an operator would have to weigh.
  quote: () => true,
  // No relay that calls the gateway brings them (NIP-WP "Posts of chosen people").
  post: ({ posts, attachedRelays, watchExternal }) =>
    posts && (attachedRelays.length > 0 || watchExternal),
};

export const optInCategories = (config: Switches): OptInCategory[] =>
  OPT_IN_CATEGORIES.filter((c) => OFFERED[c](config));

/**
 * The categories of a registration that count. One that the operator offers no longer stays in its
 * settings, and nothing is asked or loaded for it.
 */
export const categoriesOf = (
  { categories }: Pick<Preferences, "categories">,
  config: Switches,
): Category[] => {
  const offered: readonly string[] = optInCategories(config);
  const named: readonly string[] = OPT_IN_CATEGORIES;
  return categories.filter((c) => !named.includes(c) || offered.includes(c));
};
