/**
 * Type-only check (compiled by `pnpm typecheck` with lib "webworker", never run): the real
 * `ServiceWorkerGlobalScope` is accepted without a cast.
 */
/// <reference lib="webworker" />
import { createNostrPushWorker, installNostrPush } from "../../src/index.ts";

declare const self: ServiceWorkerGlobalScope;

installNostrPush(self);
installNostrPush(self, { icon: "/icon.png" });
createNostrPushWorker(self);
