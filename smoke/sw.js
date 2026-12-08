// The smoke's Service Worker: the real @nostr-push/sw IIFE build, installed as an app would.
importScripts("/nostr-push-sw.js");
const worker = self.nostrPushSW.installNostrPush(self);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Smoke-only hook (allowed stub: the notification click). Headless Chromium cannot click a
// notification, so the runner asks the worker to run the installed click handler on a real
// shown notification. It also lists the shown notifications.
self.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg?.type !== "smoke:notifications" && msg?.type !== "smoke:click") {
    return;
  }
  event.waitUntil(
    (async () => {
      const shown = await self.registration.getNotifications();
      if (msg.type === "smoke:notifications") {
        event.source.postMessage({
          id: msg.id,
          list: shown.map((n) => ({ title: n.title, tag: n.tag, data: n.data })),
        });
        return;
      }
      const n = shown.find((x) => x.tag === msg.tag);
      if (n) {
        await worker.handleNotificationClick({ notification: n, waitUntil: () => {} });
      }
      event.source.postMessage({ id: msg.id, clicked: n !== undefined });
    })(),
  );
});
