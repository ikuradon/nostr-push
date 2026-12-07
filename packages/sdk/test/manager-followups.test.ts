/** Follow-ups of the r2 review: N1 (enable input recorded first), N2 (repair flag kept), N3 (stale loaded gateway). */

import { createTestPush, FakeGateway, idle, type TestPush } from "@nostr-push/sdk/testing";
import { MESSAGE_ENDPOINT_CHANGED } from "@nostr-push/sw/messages";
import { describe, expect, it } from "vitest";
import { STATE_KEY } from "../src/manager/state.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

const started = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

const on = async (over: Parameters<typeof createTestPush>[0] = {}) => {
  const t = await started(over);
  expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
  return t;
};

const only = (t: TestPush) => {
  const [sub, ...rest] = t.gateway.subs.values();
  if (!sub || rest.length > 0) {
    throw new Error(`expected one subscription, got ${t.gateway.subs.size}`);
  }
  return sub;
};

const otherGateway = () => {
  const g = new FakeGateway("https://other.example.com");
  const k = new Uint8Array(65).fill(7);
  k[0] = 4;
  g.meta.vapid_public_key = Buffer.from(k).toString("base64url");
  return g;
};

const fetchBoth =
  (a: FakeGateway, b: FakeGateway): typeof fetch =>
  (input, init) =>
    String(input).startsWith(b.origin) ? b.fetch(input, init) : a.fetch(input, init);

describe("enable(input) while on records the input before the endpoint move (N1)", () => {
  it("offline: the choice stays pending (a) and repair applies it", async () => {
    const t = await on();
    const pm = t.pushManager;
    const endpointNow = () => pm.subscription?.endpoint;
    pm.subscription = null; // the browser dropped it; the next tap subscribes anew
    t.gateway.failNext("network");
    expect(await t.push.enable({ categories: ["mention"] })).toMatchObject({
      ok: false,
      reason: "retryLater",
    });
    const stored = await t.store.getValue<{
      accounts: Record<string, { desired?: { categories?: string[] }; pending?: { kind: string } }>;
    }>(STATE_KEY);
    expect(stored?.accounts[t.signer.pubkey]?.desired?.categories).toEqual(["mention"]);
    expect(stored?.accounts[t.signer.pubkey]?.pending?.kind).toBe("edit");
    expect(t.push.state.attention).toBe("pending");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(only(t).settings.preferences.categories).toEqual(["mention"]);
    expect(only(t).endpoint).toBe(endpointNow());
  });
});

describe("upkeep keeps a repair flag a foreground call set (N2)", () => {
  for (const [name, breakIt, detect] of [
    [
      "404",
      (t: TestPush) => t.gateway.subs.clear(),
      async (t: TestPush) => (await t.push.sendTest()).ok,
    ],
    [
      "401 invalid_token",
      (t: TestPush) => {
        only(t).token = "rotated-elsewhere";
      },
      async (t: TestPush) => (await t.push.sendTest()).ok,
    ],
    [
      "gone",
      (t: TestPush) => {
        only(t).settings.status = "gone";
      },
      async (t: TestPush) => (await t.push.refresh()).ok,
    ],
  ] as const) {
    it(`${name}: an upkeep within the renewal day contacts the record and keeps attention repair`, async () => {
      const t = await on();
      breakIt(t);
      await detect(t);
      expect(t.push.state.attention).toBe("repair");
      const prompts = t.signer.prompts;
      await t.push.handleMessage({ type: MESSAGE_ENDPOINT_CHANGED });
      await idle(t.push);
      expect(t.push.state.attention).toBe("repair");
      expect(t.signer.prompts).toBe(prompts);
    });
  }

  it("a healthy record flagged by mistake is cleared once it answers", async () => {
    const t = await on();
    t.gateway.failNext({ status: 404 }, { method: "POST" });
    expect(await t.push.sendTest()).toMatchObject({ reason: "needsRepair" });
    expect(t.push.state.attention).toBe("repair");
    await t.push.handleMessage({ type: MESSAGE_ENDPOINT_CHANGED });
    await idle(t.push);
    expect(t.push.state.attention).toBeNull();
  });
});

describe("a tab drops a loaded gateway the device moved away from (N3)", () => {
  it("another tab enabled at B: this tab follows to B and its calls work", async () => {
    const a = new FakeGateway();
    const b = otherGateway();
    const options = { platform: { fetch: fetchBoth(a, b) } };
    const tab1 = await started({ gateway: a, configuredGateway: null, options });
    expect((await tab1.push.setGateway(a.origin)).ok).toBe(true);
    const tab2 = await started({
      gateway: a,
      configuredGateway: null,
      signer: tab1.signer,
      store: tab1.store,
      pushManager: tab1.pushManager,
      notification: tab1.notification,
      locks: tab1.locks,
      channels: tab1.channels,
      options,
    });
    expect((await tab2.push.setGateway(b.origin)).ok).toBe(true);
    expect((await tab2.push.enable()).ok).toBe(true);
    await tick();
    await idle(tab1.push);
    expect(tab1.push.state.gateway?.origin).toBe(b.origin);
    expect(tab1.push.state.status).toBe("on");
    expect(await tab1.push.sendTest()).toEqual({ ok: true, value: undefined });
    expect(tab1.push.state.attention).toBeNull();
  });

  it("loadGateway never replaces another loaded gateway (start() keeps a setGateway choice)", async () => {
    const a = new FakeGateway();
    const b = otherGateway();
    const t = createTestPush({ gateway: a, options: { platform: { fetch: fetchBoth(a, b) } } });
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.setGateway(b.origin)).ok).toBe(true);
    await t.push.start();
    await idle(t.push);
    expect(t.push.state.gateway?.origin).toBe(b.origin);
  });
});

describe("gesture order (GUIDE §4)", () => {
  it("nothing reads the store between the permission prompt and subscribe", async () => {
    const t = await started();
    t.notification.permission = "default";
    const events: string[] = [];
    const store = t.store as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of ["listRecords", "getValue", "getRecord"]) {
      const original = store[name]?.bind(t.store);
      store[name] = (...args: unknown[]) => {
        events.push("read");
        return original?.(...args);
      };
    }
    const prompt = t.notification.requestPermission.bind(t.notification);
    t.notification.requestPermission = () => {
      events.push("prompt");
      return prompt();
    };
    const subscribe = t.pushManager.subscribe.bind(t.pushManager);
    t.pushManager.subscribe = (opts) => {
      events.push("subscribe");
      return subscribe(opts);
    };
    expect((await t.push.enable()).ok).toBe(true);
    const from = events.indexOf("prompt");
    expect(from).toBeGreaterThanOrEqual(0);
    expect(events.slice(from, events.indexOf("subscribe") + 1)).toEqual(["prompt", "subscribe"]);
  });
});
