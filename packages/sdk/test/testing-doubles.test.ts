import { generateSecretKey, getPublicKey, verifyEvent } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { describe, expect, it } from "vitest";
import { MemoryRecordStore, NostrPushClient, subscribeWithKey } from "../src/index.ts";
import {
  FakeBroadcastHub,
  FakeGateway,
  FakeLocks,
  FakePushManager,
  FakeServiceWorker,
  fakeNotification,
  fakeSigner,
} from "../src/testing/index.ts";

const E = { keys: { p256dh: "BAAA", auth: "AAAA" } };

describe("test doubles", () => {
  it("fakeSigner counts prompts, refuses, and switches accounts", async () => {
    const other = generateSecretKey();
    const s = fakeSigner({ switchTo: { secretKey: other, afterPrompts: 1 } });
    const first = await s.getPublicKey();
    const ev = await s.signEvent({ kind: 1, created_at: 1, tags: [], content: "" });
    expect(verifyEvent(ev)).toBe(true);
    expect(ev.pubkey).toBe(getPublicKey(other));
    expect(first).not.toBe(ev.pubkey);
    expect(s.prompts).toBe(2);
    s.reject = true;
    await expect(s.getPublicKey()).rejects.toThrow("user rejected");
  });

  it("fakeSigner hangs when asked", async () => {
    const s = fakeSigner({ hang: true });
    const r = await Promise.race([
      s.getPublicKey().then(() => "answered"),
      new Promise((r) => setTimeout(() => r("pending"), 20)),
    ]);
    expect(r).toBe("pending");
  });

  it("FakeGateway: failNext, hold, seed and PUT endpoint_exists", async () => {
    const gw = new FakeGateway();
    const alice = fakeSigner({ secretKey: TEST_SECRET_KEYS.alice });
    const store = new MemoryRecordStore();
    const client = new NostrPushClient({
      gateway: gw.origin,
      store,
      signer: alice,
      fetch: gw.fetch,
    });
    gw.failNext({ status: 429, code: "rate", retryAfter: 7 }, { method: "POST" });
    await expect(
      client.create({ subscription: { endpoint: "https://web.push.apple.com/a", ...E } }),
    ).rejects.toMatchObject({ status: 429, code: "rate", retryAfter: 7 });
    gw.failNext("network");
    await expect(client.list()).rejects.toThrow("network error");
    const held = gw.hold({ method: "POST", path: /^\/v1\/subscriptions$/ });
    const created = client.create({
      subscription: { endpoint: "https://web.push.apple.com/a", ...E },
    });
    await held.reached;
    held.release();
    const { settings } = await created;
    const other = gw.seed(alice.pubkey, "https://web.push.apple.com/b");
    await expect(
      client.replaceEndpoint(settings.id, { endpoint: "https://web.push.apple.com/b", ...E }),
    ).rejects.toMatchObject({ code: "endpoint_exists", existingId: other.id });
    // Answers injected with failNext are not in `seen`; handled requests are.
    expect(gw.bodies("POST", /^\/v1\/subscriptions$/)).toHaveLength(1);
  });

  it("FakePushManager, notification, service worker, locks and channels", async () => {
    const pm = new FakePushManager();
    const gw = new FakeGateway();
    const { subscription } = await subscribeWithKey(pm, gw.meta.vapid_public_key);
    expect(pm.subscribes).toBe(1);
    const rotated = pm.rotateEndpoint();
    expect(rotated.endpoint).not.toBe(subscription.endpoint);
    expect(rotated.vapidPublicKey).toBe(pm.subscription?.vapidPublicKey);

    const n = fakeNotification();
    n.answer = "denied";
    expect(await n.requestPermission()).toBe("denied");
    expect(n.prompts).toBe(1);

    const sw = new FakeServiceWorker(pm);
    const got: unknown[] = [];
    const l = (e: { data: unknown }) => got.push(e.data);
    sw.addEventListener("message", l);
    sw.post({ type: "x" });
    sw.removeEventListener("message", l);
    sw.post({ type: "y" });
    expect(got).toEqual([{ type: "x" }]);
    expect((await sw.ready).pushManager).toBe(pm);

    const locks = new FakeLocks();
    const order: string[] = [];
    let release = () => {};
    const first = locks.request("n", () =>
      new Promise<void>((r) => (release = r)).then(() => {
        order.push("a");
      }),
    );
    const second = locks.request("n", async () => {
      order.push("b");
    });
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["a", "b"]);

    const hub = new FakeBroadcastHub();
    const a = hub.open("nostr-push");
    const b = hub.open("nostr-push");
    const seen: unknown[] = [];
    b.addEventListener("message", (e) => seen.push(e.data));
    a.addEventListener("message", () => seen.push("echo"));
    a.postMessage({ type: "state" });
    await new Promise((r) => setTimeout(r, 1));
    expect(seen).toEqual([{ type: "state" }]);
  });
});
