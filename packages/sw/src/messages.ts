/**
 * Messages the worker posts to open windows. No imports, so a page can filter its
 * `serviceWorker` messages (`@nostr-push/sw/messages`) without loading anything else.
 */

/** Prefix of every message `type` the worker posts. */
export const MESSAGE_PREFIX = "nostr-push:";
/** A wake push, or a push the worker could not show in full: sync the account `to`. */
export const MESSAGE_SYNC = "nostr-push:sync";
/** A notification was clicked; `notification` carries its routing. */
export const MESSAGE_CLICK = "nostr-push:click";
/** The browser replaced the push subscription. */
export const MESSAGE_ENDPOINT_CHANGED = "nostr-push:endpoint-changed";

/** Whether a `message` event's data is one of the worker's messages (not a validation of it). */
export const isNostrPushMessage = (data: unknown): boolean => {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" && type.startsWith(MESSAGE_PREFIX);
};
