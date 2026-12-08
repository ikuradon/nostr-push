/** Prompt-free upkeep and repair (design §5.1 `start` steps 1–6, `repair`, §5.5 autoRepair). */
import { base64urlEncode, generateSecretKey, randomBytes } from "@nostr-push/protocol";
import {
  createTestPush,
  type FakeSigner,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import type { NostrPushOptions } from "../src/manager/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const RENEW = /\/renew$/;
const DAY_MS = 86_400_000;

const on = async (
  over: Parameters<typeof createTestPush>[0] = {},
  categories: ("reply" | "mention")[] = ["reply"],
): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  expect((await t.push.enable({ categories })).ok).toBe(true);
  return t;
};

/** Runs one upkeep and waits for it (as the Service Worker's endpoint-changed message does). */
const upkeep = async (t: TestPush) => {
  expect(await t.push.handleMessage({ type: "nostr-push:endpoint-changed" })).toBe(true);
  await idle(t.push);
};

/** The upkeep must not sign, prompt or create. */
const promptFree = async (t: TestPush, run: () => Promise<void>) => {
  const prompts = t.signer.prompts;
  const signed = t.gateway.seen.filter((s) => s.auth === "nip98").length;
  const creates = t.gateway.bodies("POST", CREATE).length;
  const subscribes = t.pushManager.subscribes;
  await run();
  expect(t.signer.prompts).toBe(prompts);
  expect(t.gateway.seen.filter((s) => s.auth === "nip98")).toHaveLength(signed);
  expect(t.gateway.bodies("POST", CREATE)).toHaveLength(creates);
  expect(t.pushManager.subscribes).toBe(subscribes);
};

const subOf = (t: TestPush) => {
  const sub = t.gateway.subs.get(t.push.state.applied?.id as string);
  if (!sub) {
    throw new Error("no subscription");
  }
  return sub;
};

const vapidKey = (): string => {
  const b = randomBytes(65);
  b[0] = 4;
  return base64urlEncode(b);
};

describe("upkeep: renew failures (step 5)", () => {
  for (const [name, breakIt] of [
    ["404", (t: TestPush) => t.gateway.subs.delete(t.push.state.applied?.id as string)],
    [
      "401 invalid_token",
      (t: TestPush) => {
        subOf(t).token = "rotated-elsewhere";
      },
    ],
    [
      "409 gone",
      (t: TestPush) => {
        subOf(t).settings.status = "gone";
      },
    ],
  ] as const) {
    it(`${name}: attention repair without any prompt; repair fixes it`, async () => {
      const t = await on();
      breakIt(t);
      t.clock.advance(2 * DAY_MS);
      await promptFree(t, () => upkeep(t));
      expect(t.push.state.attention).toBe("repair");
      expect(t.push.state.status).toBe("on");
      expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
      expect(t.push.state.attention).toBeNull();
      const sub = subOf(t);
      expect(sub.settings.status).toBe("active");
      expect(sub.settings.preferences.categories).toEqual(["reply"]);
      expect(sub.endpoint).toBe(t.pushManager.subscription?.endpoint);
    });
  }

  for (const [name, failure] of [
    ["offline", "network"],
    ["5xx", { status: 502 }],
    ["429 rate", { status: 429, code: "rate" }],
    ["429 limit", { status: 429, code: "limit" }],
  ] as const) {
    it(`${name}: no attention, renewed on the next trigger`, async () => {
      const t = await on();
      t.clock.advance(2 * DAY_MS);
      t.gateway.failNext(failure, { method: "POST", path: RENEW });
      await promptFree(t, () => upkeep(t));
      expect(t.push.state.attention).toBeNull();
      const renews = t.gateway.bodies("POST", RENEW).length;
      await upkeep(t);
      expect(t.gateway.bodies("POST", RENEW)).toHaveLength(renews + 1);
    });
  }

  it("renews with the bearer token when due, never the signer", async () => {
    const t = await on();
    await promptFree(t, () => upkeep(t));
    expect(t.gateway.bodies("POST", RENEW)).toHaveLength(0);
    t.clock.advance(2 * DAY_MS);
    await promptFree(t, () => upkeep(t));
    expect(t.gateway.seen.filter((s) => RENEW.test(s.path)).map((s) => s.auth)).toEqual(["bearer"]);
  });
});

describe("upkeep: browser subscription (step 4)", () => {
  it("VAPID key change: attention repair; repair resubscribes and moves the record", async () => {
    const t = await on();
    const oldEndpoint = t.pushManager.subscription?.endpoint;
    t.gateway.meta.vapid_public_key = vapidKey();
    await promptFree(t, () => upkeep(t));
    expect(t.push.state.attention).toBe("repair");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.pushManager.subscription?.vapidPublicKey).toBe(t.gateway.meta.vapid_public_key);
    expect(t.pushManager.subscription?.endpoint).not.toBe(oldEndpoint);
    expect(subOf(t).endpoint).toBe(t.pushManager.subscription?.endpoint);
    expect(t.push.state.attention).toBeNull();
    expect(t.gateway.subs.size).toBe(1);
  });

  it("endpoint change with two enabled accounts: bearer PUT for both, no prompt", async () => {
    const a = fakeSigner();
    const b = fakeSigner();
    const signers = new Map<string, FakeSigner>([
      [a.pubkey, a],
      [b.pubkey, b],
    ]);
    const options: NostrPushOptions = { signer: (acct) => signers.get(acct) };
    const t = createTestPush({ signer: a, options });
    await t.push.start();
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await idle(t.push);
    const prompts = a.prompts + b.prompts;
    const next = t.pushManager.rotateEndpoint();
    await upkeep(t);
    expect(a.prompts + b.prompts).toBe(prompts);
    const puts = t.gateway.seen.filter((s) => s.method === "PUT");
    expect(puts.map((s) => s.auth)).toEqual(["bearer", "bearer"]);
    expect([...t.gateway.subs.values()].map((s) => s.endpoint)).toEqual([
      next.endpoint,
      next.endpoint,
    ]);
    expect((await t.store.listRecords()).map((r) => r.endpoint)).toEqual([
      next.endpoint,
      next.endpoint,
    ]);
    expect(t.push.state.attention).toBeNull();
  });

  it("a failed PUT for one account is retried on the next upkeep (per-record compare)", async () => {
    const t = await on();
    const next = t.pushManager.rotateEndpoint();
    t.gateway.failNext("network", { method: "PUT" });
    await upkeep(t);
    expect(subOf(t).endpoint).not.toBe(next.endpoint);
    expect(t.push.state.attention).toBeNull();
    await upkeep(t);
    expect(subOf(t).endpoint).toBe(next.endpoint);
  });

  it("an endpoint origin change needs NIP-98: attention repair (never signed in the background)", async () => {
    const t = await on();
    t.pushManager.endpointOrigin = "https://fcm.googleapis.com";
    t.pushManager.rotateEndpoint();
    await promptFree(t, () => upkeep(t));
    expect(t.push.state.attention).toBe("repair");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(new URL(subOf(t).endpoint).origin).toBe("https://fcm.googleapis.com");
    expect(t.push.state.attention).toBeNull();
  });

  it("no browser subscription at all: attention repair; repair subscribes and moves", async () => {
    const t = await on();
    await t.pushManager.subscription?.unsubscribe();
    await promptFree(t, () => upkeep(t));
    expect(t.push.state.attention).toBe("repair");
    expect((await t.push.repair()).ok).toBe(true);
    expect(subOf(t).endpoint).toBe(t.pushManager.subscription?.endpoint);
  });

  it("permission revoked: attention permission, no subscribe, no gateway call", async () => {
    const t = await on();
    t.notification.permission = "denied";
    // No registration request (a metadata read is not one).
    const calls = () => t.gateway.seen.filter((s) => s.path !== "/.well-known/nostr-push.json");
    const seen = calls().length;
    t.clock.advance(2 * DAY_MS);
    await promptFree(t, () => upkeep(t));
    expect(calls()).toHaveLength(seen);
    expect(t.push.state.attention).toBe("permission");
    expect(t.push.state.permission).toBe("denied");
    // The permission change event re-evaluates the state.
    t.notification.permission = "granted";
    t.permissions.change();
    await idle(t.push);
    expect(t.push.state.attention).toBeNull();
  });
});

describe("upkeep never prompts", () => {
  it("a new tab's start(): renew, endpoint move and a broken record without one signer call (prompts === 0)", async () => {
    const secretKey = generateSecretKey();
    const t = await on({ signer: fakeSigner({ secretKey }) });
    const fresh = fakeSigner({ secretKey });
    t.clock.advance(2 * DAY_MS);
    t.pushManager.rotateEndpoint();
    const t2 = createTestPush({
      signer: fresh,
      gateway: t.gateway,
      store: t.store,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
      clock: t.clock,
    });
    await t2.push.start();
    await t2.push.setAccount(fresh.pubkey);
    await idle(t2.push);
    expect(subOf(t).endpoint).toBe(t.pushManager.subscription?.endpoint);
    // A broken record: still no prompt and no re-create, only attention.
    t.gateway.subs.delete(t2.push.state.applied?.id as string);
    t.clock.advance(2 * DAY_MS);
    await upkeep(t2);
    expect(t2.push.state.attention).toBe("repair");
    expect(fresh.prompts).toBe(0);
    expect(t.gateway.subs.size).toBe(0);
  });
});

describe("upkeep: gate (step 1)", () => {
  it("an enabled account without a live record: attention repair, never re-created in the background", async () => {
    const t = await on();
    const r = (await t.store.listRecords())[0];
    await t.store.deleteRecord(r?.gateway as string, r?.sub as string, r?.to as string);
    await promptFree(t, () => upkeep(t));
    expect(t.push.state.attention).toBe("repair");
    expect(t.push.state.status).toBe("on");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.push.state.attention).toBeNull();
    expect(await t.store.listRecords()).toHaveLength(1);
  });

  it("nothing enabled: only retired deletes are retried", async () => {
    const t = await on();
    t.gateway.failNext("network", { method: "DELETE" });
    expect(await t.push.disable()).toMatchObject({ ok: true, value: { pendingDeletes: 1 } });
    await promptFree(t, () => upkeep(t));
    expect(await t.store.listRecords()).toEqual([]);
    expect(t.gateway.subs.size).toBe(0);
  });

  it("repair is refused for an account that is not enabled (nothing created)", async () => {
    const t = createTestPush();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect(await t.push.repair()).toMatchObject({ reason: "refused", detail: "notEnabled" });
    expect(t.gateway.bodies("POST", CREATE)).toHaveLength(0);
  });
});

describe("reconcile re-create adoption vs pending (b)", () => {
  /** The SW could not move the record; the new endpoint is held by another subscription unknown here. */
  const flaggedWithHolder = async (
    t: TestPush,
    holder: { generation: number; categories: ("reply" | "repost" | "mention")[] },
    keepPreferences = true,
  ) => {
    const next = t.pushManager.rotateEndpoint();
    const [r] = await t.store.listRecords();
    if (!r) {
      throw new Error("no record");
    }
    await t.store.updateRecord(r.gateway, r.sub, r.to, (cur) => {
      if (!cur) {
        return undefined;
      }
      const { preferences, ...rest } = cur;
      return { ...rest, endpointNeedsUpdate: true, ...(keepPreferences ? { preferences } : {}) };
    });
    return t.gateway.seed(t.signer.pubkey, next.endpoint, {
      generation: holder.generation,
      preferences: {
        categories: holder.categories,
        from: "all",
        mutes: {},
        public_mute_list: true,
      },
    });
  };

  it("unknown endpoint_exists: upkeep only flags it (no signer); repair adopts a newer holder (kept)", async () => {
    const t = await on({}, ["reply"]);
    const holder = await flaggedWithHolder(t, { generation: 2, categories: ["repost"] });
    await promptFree(t, () => upkeep(t));
    expect(t.push.state.attention).toBe("repair");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.push.state.applied?.id).toBe(holder.id);
    // Adopted: the holder was edited after its creation, its settings win.
    expect(t.push.state.desired).toEqual({ categories: ["repost"], dm: false });
    expect(t.push.state.attention).toBeNull();
  });

  it("a record without preferences ('none') stays pending (b) when the PATCH fails; refresh keeps it; repair applies", async () => {
    const t = await on({}, ["reply"]);
    const holder = await flaggedWithHolder(t, { generation: 1, categories: ["repost"] }, false);
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect(await t.push.repair()).toMatchObject({ ok: false, reason: "retryLater" });
    expect(t.push.state).toMatchObject({
      attention: "pending",
      desired: { categories: ["reply"] },
      applied: { id: holder.id, categories: ["repost"] },
    });
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.attention).toBe("pending");
    expect(t.gateway.subs.get(holder.id)?.settings.preferences.categories).toEqual(["repost"]);
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.gateway.subs.get(holder.id)?.settings.preferences.categories).toEqual(["reply"]);
    expect(t.push.state.attention).toBeNull();
  });

  it("'failed' (the carried preferences could not be PATCHed) is pending (b) too", async () => {
    const t = await on({}, ["reply"]);
    const holder = await flaggedWithHolder(t, { generation: 1, categories: ["repost"] });
    // L1's own PATCH of the record's preferences fails, then the manager's too.
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect(await t.push.repair()).toMatchObject({ ok: false, reason: "retryLater" });
    expect(t.push.state).toMatchObject({ attention: "pending", applied: { id: holder.id } });
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.gateway.subs.get(holder.id)?.settings.preferences.categories).toEqual(["reply"]);
  });
});

describe("autoRepair (opt-in, Q4)", () => {
  it("whenSignerReady repairs after upkeep only while presence is silent", async () => {
    let presence: "silent" | "interactive" = "interactive";
    const listeners = new Set<() => void>();
    const t = await on({
      options: {
        upkeep: { autoRepair: "whenSignerReady" },
        presence: {
          state: () => presence,
          onChange: (cb) => {
            listeners.add(cb);
            return () => listeners.delete(cb);
          },
        },
      },
    });
    t.gateway.subs.delete(t.push.state.applied?.id as string);
    t.clock.advance(2 * DAY_MS);
    await upkeep(t);
    await idle(t.push);
    expect(t.push.state.attention).toBe("repair");
    // The signer becomes silent: the repair runs by itself.
    presence = "silent";
    for (const l of listeners) {
      l();
    }
    await new Promise((r) => setTimeout(r, 0));
    await idle(t.push);
    expect(t.push.state.attention).toBeNull();
    expect(t.gateway.subs.size).toBe(1);
  });

  it("default never: upkeep leaves attention for a click", async () => {
    const t = await on({ options: { presence: { state: () => "silent" } } });
    t.gateway.subs.delete(t.push.state.applied?.id as string);
    t.clock.advance(2 * DAY_MS);
    await upkeep(t);
    await idle(t.push);
    expect(t.push.state.attention).toBe("repair");
  });
});
