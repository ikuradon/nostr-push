/**
 * Classic-script build for `importScripts("nostr-push-sw.js")`. Exposes `self.nostrPushSW`
 * inside the worker only (no page global):
 *
 *   importScripts("/nostr-push-sw.js");
 *   self.nostrPushSW.installNostrPush(self, { icon: "/icon.png" });
 */
import { IndexedDbRecordStore, MemoryRecordStore } from "./store.ts";
import { DEFAULT_TEXTS } from "./texts.ts";
import { createNostrPushWorker, installNostrPush } from "./worker.ts";

(globalThis as unknown as { nostrPushSW: unknown }).nostrPushSW = {
  installNostrPush,
  createNostrPushWorker,
  IndexedDbRecordStore,
  MemoryRecordStore,
  DEFAULT_TEXTS,
};
