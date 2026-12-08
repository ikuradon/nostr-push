// The smoke's Service Worker: the real @nostr-push/sw IIFE build, installed as an app would.
importScripts("/nostr-push-sw.js");

// What the worker showed: every resolved showNotification call. Chromium sometimes drops a
// shown notification (getNotifications() no longer lists it, or a desktop notification
// daemon closed it), which is not the worker's doing; the smoke hook below falls back to this.
const shownByWorker = new Map();
const show = self.registration.showNotification.bind(self.registration);
self.registration.showNotification = async (title, options = {}) => {
  await show(title, options);
  shownByWorker.set(options.tag ?? "", {
    title,
    tag: options.tag ?? "",
    data: options.data ?? null,
  });
};

const worker = self.nostrPushSW.installNostrPush(self);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Smoke-only hook (allowed stub: the notification click). Headless Chromium cannot click a
// notification, so the runner asks the worker to run the installed click handler on a shown
// notification: the one Chromium lists, else the one the worker showed (see above). It also
// lists the shown notifications. Every request gets an answer, also when it fails.
self.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg?.type !== "smoke:notifications" && msg?.type !== "smoke:click") {
    return;
  }
  event.waitUntil(
    (async () => {
      try {
        const listed = await self.registration.getNotifications();
        const shown = [
          ...listed.map((n) => ({ title: n.title, tag: n.tag, data: n.data, listed: true })),
          ...[...shownByWorker.values()]
            .filter((s) => !listed.some((n) => n.tag === s.tag))
            .map((s) => ({ ...s, listed: false })),
        ];
        if (msg.type === "smoke:notifications") {
          event.source.postMessage({ id: msg.id, list: shown });
          return;
        }
        const n =
          listed.find((x) => x.tag === msg.tag) ??
          (shownByWorker.has(msg.tag)
            ? { ...shownByWorker.get(msg.tag), close: () => undefined }
            : undefined);
        if (n) {
          shownByWorker.delete(msg.tag);
          await worker.handleNotificationClick({ notification: n, waitUntil: () => {} });
        }
        event.source.postMessage({ id: msg.id, clicked: n !== undefined });
      } catch (e) {
        event.source.postMessage({ id: msg.id, error: String(e?.stack ?? e) });
      }
    })(),
  );
});
