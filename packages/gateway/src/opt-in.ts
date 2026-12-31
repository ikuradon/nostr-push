/**
 * The categories a client has to name (`opt_in_categories`, NIP-WP "Preferences"). Which of them this
 * gateway offers is said here and nowhere else: the metadata follow it, and the check of every
 * create and change follows the metadata.
 */
import { OPT_IN_CATEGORIES, type OptInCategory } from "@nostr-push/protocol";
import type { GatewayConfig } from "./config.ts";

/**
 * Under which settings a category is offered. It gets its entry with the code that judges its events
 * and not before: a client shows a switch for what it finds in the metadata, and one that does nothing
 * looks to its user like posts that nobody writes.
 */
const OFFERED: Partial<Record<OptInCategory, (config: GatewayConfig) => boolean>> = {
  // Judged from the event alone, so there is nothing that an operator would have to weigh.
  quote: () => true,
};

export const optInCategories = (config: GatewayConfig): OptInCategory[] =>
  OPT_IN_CATEGORIES.filter((c) => OFFERED[c]?.(config) === true);
