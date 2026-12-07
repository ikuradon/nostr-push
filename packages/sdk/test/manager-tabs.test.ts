/** Cross-tab coordination and Service Worker messages (design §5.5). */

import { createTestPush, idle, type TestPush } from "@nostr-push/sdk/testing";
import { MESSAGE_CLICK, MESSAGE_ENDPOINT_CHANGED, MESSAGE_SYNC } from "@nostr-push/sw/messages";
import { describe, expect, it } from "vitest";

const CREATE = /^\/v1\/subscriptions$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A second tab of the same browser (shared store, gateway, push manager, locks, channels). */
const secondTab = (t: TestPush, over: Parameters<typeof createTestPush>[0] = {}) =>
  createTestPush({
    gateway: t.gateway,
    signer: t.signer,
    store: t.store,
    pushManager: t.pushManager,
    notification: t.notification,
    locks: t.locks,
    channels: t.channels,
    clock: t.clock,
    ...over,
  });

const started = async (t: TestPush) => {
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

describe("two tabs", () => {
  it("see each other's commits through BroadcastChannel", async () => {
    const a = await started(createTestPush());
    const b = await started(secondTab(a));
    expect(b.push.state.status).toBe("off");
    expect((await a.push.enable({ categories: ["reply"] })).ok).toBe(true);
    await tick();
    expect(b.push.state.status).toBe("on");
    expect(b.push.state.desired?.categories).toEqual(["reply"]);
    expect((await b.push.setCategories(["mention"])).ok).toBe(true);
    await tick();
    expect(a.push.state.desired?.categories).toEqual(["mention"]);
    expect((await b.push.disable()).ok).toBe(true);
    await tick();
    expect(a.push.state.status).toBe("off");
    expect(a.channels.posted.length).toBeGreaterThan(0);
  });

  it("without BroadcastChannel: re-read on focus and when visible", async () => {
    const noChannel = { options: { platform: { broadcastChannel: undefined } } };
    const a = await started(createTestPush(noChannel));
    const b = await started(secondTab(a, noChannel));
    expect((await a.push.enable()).ok).toBe(true);
    await tick();
    expect(b.push.state.status).toBe("off");
    b.window.dispatch("focus");
    await tick();
    expect(b.push.state.status).toBe("on");
    expect((await a.push.disable()).ok).toBe(true);
    b.document.dispatch("visibilitychange");
    await tick();
    await idle(b.push);
    expect(b.push.state.status).toBe("off");
  });

  it("two tabs enable at once: the lock serialises, one create, the second applies its input as an edit", async () => {
    const a = await started(createTestPush());
    const b = await started(secondTab(a));
    const [ra, rb] = await Promise.all([
      a.push.enable({ categories: ["reply"] }),
      b.push.enable({ categories: ["reply", "repost"] }),
    ]);
    expect(ra).toMatchObject({ ok: true });
    expect(rb).toMatchObject({ ok: true, value: { categories: ["reply", "repost"] } });
    expect(a.gateway.bodies("POST", CREATE)).toHaveLength(1);
    expect(a.gateway.subs.size).toBe(1);
    await tick();
    expect(a.push.state.desired?.categories).toEqual(["reply", "repost"]);
  });

  it("an enable in one tab whose browser subscription another tab's disable dropped asks for a new tap", async () => {
    const a = await started(createTestPush());
    const b = await started(secondTab(a));
    expect((await a.push.enable()).ok).toBe(true);
    // Tab A's disable holds the lock (DELETE pending) while tab B subscribes again.
    const held = a.gateway.hold({ method: "DELETE" });
    const disabling = a.push.disable();
    await held.reached;
    await tick(); // tab B has seen the disable's intent (epoch + 1)
    const enabling = b.push.enable();
    await tick();
    held.release();
    await disabling;
    // B subscribed (reusing the browser's subscription) before A's disable dropped it: no create.
    expect(await enabling).toMatchObject({
      ok: false,
      reason: "needsUserGesture",
      detail: "subscriptionGone",
    });
    expect(a.gateway.subs.size).toBe(0);
    expect(a.gateway.bodies("POST", CREATE)).toHaveLength(1);
  });
});

describe("Service Worker messages", () => {
  it("endpoint-changed runs upkeep (bearer PUT), sync reaches on('sync'), clicks are buffered", async () => {
    const t = await started(createTestPush());
    expect((await t.push.enable()).ok).toBe(true);
    const syncs: string[] = [];
    const off = t.push.on("sync", (e) => syncs.push(e.account));
    const next = t.pushManager.rotateEndpoint();
    t.serviceWorker.post({ type: MESSAGE_ENDPOINT_CHANGED });
    await tick();
    await idle(t.push);
    expect([...t.gateway.subs.values()][0]?.endpoint).toBe(next.endpoint);
    t.serviceWorker.post({ type: MESSAGE_SYNC, to: t.signer.pubkey });
    expect(syncs).toEqual([t.signer.pubkey]);
    off();
    t.serviceWorker.post({ type: MESSAGE_SYNC, to: t.signer.pubkey });
    expect(syncs).toHaveLength(1);
    for (let i = 0; i < 40; i++) {
      t.serviceWorker.post({ type: MESSAGE_CLICK, notification: { category: String(i) } });
    }
    await tick();
    // Bounded: the newest 32 wait for the first handler.
    const clicks: (string | undefined)[] = [];
    t.push.onNotificationClick((c) => {
      clicks.push(c.category);
    });
    await tick();
    expect(clicks).toHaveLength(32);
    expect(clicks[0]).toBe("8");
  });

  it("listen.serviceWorkerMessages false: no listener; the app forwards with handleMessage", async () => {
    const t = await started(
      createTestPush({ options: { listen: { serviceWorkerMessages: false } } }),
    );
    expect(t.serviceWorker.listeners).toBe(0);
    const syncs: string[] = [];
    t.push.on("sync", (e) => syncs.push(e.account));
    expect(await t.push.handleMessage({ type: "share-target" })).toBe(false);
    expect(await t.push.handleMessage(null)).toBe(false);
    expect(await t.push.handleMessage({ type: MESSAGE_SYNC, to: "ab".repeat(32) })).toBe(true);
    expect(syncs).toEqual(["ab".repeat(32)]);
  });
});

describe("triggers", () => {
  it("visible/online upkeep is throttled by minIntervalMs", async () => {
    const t = await started(createTestPush({ options: { upkeep: { minIntervalMs: 60_000 } } }));
    expect((await t.push.enable()).ok).toBe(true);
    const next = t.pushManager.rotateEndpoint();
    t.window.dispatch("online");
    await tick();
    await idle(t.push);
    expect([...t.gateway.subs.values()][0]?.endpoint).not.toBe(next.endpoint);
    t.clock.advance(61_000);
    t.window.dispatch("online");
    await tick();
    await idle(t.push);
    expect([...t.gateway.subs.values()][0]?.endpoint).toBe(next.endpoint);
    const again = t.pushManager.rotateEndpoint();
    t.document.visibilityState = "hidden";
    t.clock.advance(61_000);
    t.document.dispatch("visibilitychange");
    await tick();
    expect([...t.gateway.subs.values()][0]?.endpoint).not.toBe(again.endpoint);
    t.document.visibilityState = "visible";
    t.document.dispatch("visibilitychange");
    await tick();
    await idle(t.push);
    expect([...t.gateway.subs.values()][0]?.endpoint).toBe(again.endpoint);
  });

  it("upkeep.onVisible false: no visibility/online upkeep", async () => {
    const t = await started(createTestPush({ options: { upkeep: { onVisible: false } } }));
    expect((await t.push.enable()).ok).toBe(true);
    const next = t.pushManager.rotateEndpoint();
    t.clock.advance(10 * 3_600_000);
    t.window.dispatch("online");
    await tick();
    expect([...t.gateway.subs.values()][0]?.endpoint).not.toBe(next.endpoint);
  });
});
