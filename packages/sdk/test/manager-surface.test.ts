/** Snapshot, presence wait, Service Worker messages, triggers, other tabs and the returned object (review r1: m5, m6, nits). */

import { createTestPush, idle, type TestPush } from "@nostr-push/sdk/testing";
import { MESSAGE_ENDPOINT_CHANGED } from "@nostr-push/sw/messages";
import { describe, expect, it } from "vitest";
import { createNostrPush } from "../src/manager/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

const started = async (t: TestPush): Promise<TestPush> => {
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

describe("the snapshot is immutable all the way down (m5)", () => {
  it("its arrays cannot be changed, and internal state never leaks through them", async () => {
    const t = await started(createTestPush());
    expect((await t.push.enable({ categories: ["reply", "mention"] })).ok).toBe(true);
    const s = t.push.state;
    expect(() => s.gateway?.categories.splice(0)).toThrow(TypeError);
    expect(() => s.desired?.categories.push("repost")).toThrow(TypeError);
    expect(() => s.applied?.categories.pop()).toThrow(TypeError);
    expect(() => s.otherAccounts.push("x")).toThrow(TypeError);
    expect((await t.push.setCategories(["mention"])).ok).toBe(true);
    expect([...t.gateway.subs.values()][0]?.settings.preferences.categories).toEqual(["mention"]);
    expect(t.push.state.gateway?.categories).toContain("reply");
  });
});

describe("presence wait without start() (m6)", () => {
  it("enable starts the wait for the signer extension itself", async () => {
    const t = createTestPush({
      options: {
        presence: {
          state: () => "interactive",
          whenReady: () => new Promise<void>((r) => setTimeout(r, 1)),
        },
      },
    });
    await t.push.setAccount(t.signer.pubkey);
    expect(await t.push.enable()).toMatchObject({ ok: false, detail: "signerNotReady" });
    await tick();
    expect((await t.push.enable()).ok).toBe(true);
  });
});

describe("Service Worker messages", () => {
  it("start() calls startMessages() after adding its listener", async () => {
    const t = createTestPush();
    expect(t.serviceWorker.started).toBe(0);
    await started(t);
    expect(t.serviceWorker.listeners).toBe(1);
    expect(t.serviceWorker.started).toBe(1);
    const off = createTestPush({ options: { listen: { serviceWorkerMessages: false } } });
    await started(off);
    expect(off.serviceWorker.started).toBe(0);
  });

  it("an endpoint-changed message during an upkeep run is not lost: the upkeep runs once more", async () => {
    const t = await started(createTestPush());
    expect((await t.push.enable()).ok).toBe(true);
    t.pushManager.rotateEndpoint();
    const held = t.gateway.hold({ method: "PUT" });
    const first = t.push.handleMessage({ type: MESSAGE_ENDPOINT_CHANGED });
    await held.reached;
    // The browser changed the endpoint again while the first run is moving the record.
    const latest = t.pushManager.rotateEndpoint();
    const second = t.push.handleMessage({ type: MESSAGE_ENDPOINT_CHANGED });
    held.release();
    await Promise.all([first, second]);
    await idle(t.push);
    expect([...t.gateway.subs.values()][0]?.endpoint).toBe(latest.endpoint);
  });
});

describe("other tabs before start() (nit)", () => {
  it("a commit made before start() reaches the other tabs", async () => {
    const a = createTestPush();
    const b = await started(
      createTestPush({
        gateway: a.gateway,
        signer: a.signer,
        store: a.store,
        pushManager: a.pushManager,
        notification: a.notification,
        locks: a.locks,
        channels: a.channels,
        clock: a.clock,
      }),
    );
    expect(b.push.state.status).toBe("off");
    await a.push.setAccount(a.signer.pubkey);
    expect(await a.push.enable()).toMatchObject({ ok: true });
    await tick();
    expect(b.push.state.status).toBe("on");
    a.push.dispose();
    // The channel a opened lazily is closed with it; b's stays open.
    expect(a.channels.channels.map((c) => c.closed)).toEqual([false, true]);
  });
});

describe("createNostrPush returns the NostrPush API only (nit)", () => {
  it("no internal method or buffer is reachable", () => {
    const push = createNostrPush({ gateway: "https://push.example.com" });
    for (const name of [
      "read",
      "commit",
      "update",
      "client",
      "boundSigner",
      "fetcher",
      "whenAccount",
      "verifier",
      "lock",
    ]) {
      expect((push as unknown as Record<string, unknown>)[name]).toBeUndefined();
    }
    expect(Object.isFrozen(push)).toBe(true);
    expect(push.getSnapshot()).toBe(push.state);
    expect(typeof push.withClient).toBe("function");
    push.dispose();
  });

  it("works as an unbound method holder (React and Svelte pass the functions around)", async () => {
    const t = createTestPush();
    const { start, setAccount, enable, getSnapshot, subscribe } = t.push;
    await start();
    await setAccount(t.signer.pubkey);
    expect((await enable()).ok).toBe(true);
    expect(getSnapshot().status).toBe("on");
    let seen = 0;
    subscribe(() => seen++)();
    expect(seen).toBe(1);
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(1);
  });
});
