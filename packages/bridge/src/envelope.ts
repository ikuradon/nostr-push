/** What Apple is handed: the push as it came, and the words for when nobody opens it. */
import { base64Encode } from "@nostr-push/protocol";

/**
 * The alert iOS shows when the app's Notification Service Extension does not get to run. The
 * bridge does not know what the push says or from whom it is.
 */
export interface Alert {
  title: string;
  /** Key of the title in the app's strings (`title-loc-key`). */
  titleKey: string;
  body: string;
  /** Key of the text in the app's strings (`loc-key`). */
  bodyKey: string;
}

/**
 * The words are their own keys: whichever of the two iOS falls back to when the app has no
 * translation, they are shown.
 */
export const DEFAULT_ALERT: Alert = {
  title: "Nostr",
  titleKey: "Nostr",
  body: "New notification",
  bodyKey: "New notification",
};

/** The JSON for APNs around a still-encrypted Web Push body. */
export const envelope = (alert: Alert, body: Uint8Array): string =>
  JSON.stringify({
    aps: {
      alert: {
        title: alert.title,
        "title-loc-key": alert.titleKey,
        body: alert.body,
        "loc-key": alert.bodyKey,
      },
      "mutable-content": 1,
    },
    wp: base64Encode(body),
  });
