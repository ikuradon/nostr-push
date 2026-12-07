/** Default notification texts. Hosts override them through `NostrPushWorkerOptions.texts`. */
export interface NotificationTexts {
  appName: string;
  genericTitle: string;
  genericBody: string;
  categoryTitles: Record<string, string>;
  wakeTitle: string;
  /**
   * Body of a data-only (wake) push. A string (JSON-friendly) or a function of the pending
   * count. As a string it is used when the count is unknown or 1, and for every count when
   * `wakeBodyCount` is not set.
   */
  wakeBody: string | ((count: number | undefined) => string);
  /**
   * Body of a wake push with a count above 1, for a string `wakeBody`. `{count}` is replaced
   * by the count. Ignored when `wakeBody` is a function.
   */
  wakeBodyCount?: string;
  activationTitle: string;
  activationBody: string;
  expiringTitle: string;
  /** Shown before the background renew (its result is not known yet). */
  expiringBody: string;
  testTitle: string;
  testBody: string;
}

export const DEFAULT_TEXTS: NotificationTexts = {
  appName: "Nostr",
  genericTitle: "New notification",
  genericBody: "Open the app to see it.",
  categoryTitles: {
    dm: "New direct message",
    reply: "New reply",
    mention: "New mention",
    repost: "New repost",
    reaction: "New reaction",
    zap: "New zap",
  },
  wakeTitle: "New notifications",
  wakeBody: "Open the app to see them.",
  wakeBodyCount: "{count} new notifications",
  activationTitle: "Notifications enabled",
  activationBody: "This device will now receive notifications.",
  expiringTitle: "Notifications",
  expiringBody:
    "Notifications on this device are being renewed. If this keeps appearing, open the app.",
  testTitle: "Test notification",
  testBody: "Notifications are working.",
};

/**
 * Merges host texts over the defaults. The default `wakeBodyCount` (English) applies only
 * while `wakeBody` is not overridden: a translated `wakeBody` alone is used for every count.
 */
export const resolveTexts = (overrides: Partial<NotificationTexts> = {}): NotificationTexts => {
  const texts: NotificationTexts = { ...DEFAULT_TEXTS, ...overrides };
  if (overrides.wakeBody !== undefined && overrides.wakeBodyCount === undefined) {
    delete texts.wakeBodyCount;
  }
  return texts;
};

/** The body of a wake push for `count` pending notifications. */
export const wakeBodyText = (texts: NotificationTexts, count: number | undefined): string => {
  if (typeof texts.wakeBody === "function") {
    return texts.wakeBody(count);
  }
  if (count !== undefined && count > 1 && texts.wakeBodyCount !== undefined) {
    return texts.wakeBodyCount.replaceAll("{count}", String(count));
  }
  return texts.wakeBody;
};
