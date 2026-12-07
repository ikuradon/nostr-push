/** Default notification texts. Hosts override them through `NostrPushWorkerOptions.texts`. */
export interface NotificationTexts {
  appName: string;
  genericTitle: string;
  genericBody: string;
  categoryTitles: Record<string, string>;
  wakeTitle: string;
  wakeBody: (count: number | undefined) => string;
  activationTitle: string;
  activationBody: string;
  expiringTitle: string;
  expiringRenewedBody: string;
  expiringFailedBody: string;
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
  wakeBody: (count) =>
    count && count > 1 ? `${count} new notifications` : "Open the app to see them.",
  activationTitle: "Notifications enabled",
  activationBody: "This device will now receive notifications.",
  expiringTitle: "Notifications",
  expiringRenewedBody: "Notifications on this device were renewed.",
  expiringFailedBody: "Notifications on this device expire soon. Open the app to keep them.",
  testTitle: "Test notification",
  testBody: "Notifications are working.",
};
