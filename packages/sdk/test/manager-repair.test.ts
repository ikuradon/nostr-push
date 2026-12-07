/** repair() and autoRepair (review r1: M2, M8, M9, m1, m9). */

import {
  createTestPush,
  type FakeSigner,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import type { NostrPushOptions } from "../src/manager/index.ts";
import { STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

const on = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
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

const storedAccount = async (t: TestPush, pubkey: string) =>
  (
    await t.store.getValue<{
      accounts: Record<string, { attention?: string; pending?: { kind: string } }>;
    }>(STATE_KEY)
  )?.accounts[pubkey];

describe("repair right after a foreground call failed (M2, no clock advance)", () => {
  const sendTestFails = async (t: TestPush) =>
    expect(await t.push.sendTest()).toMatchObject({ ok: false, reason: "needsRepair" });
  for (const [name, breakIt, detect] of [
    ["404", (t: TestPush) => t.gateway.subs.clear(), sendTestFails],
    [
      "401 invalid_token",
      (t: TestPush) => {
        only(t).token = "rotated-elsewhere";
      },
      sendTestFails,
    ],
    [
      "gone",
      (t: TestPush) => {
        only(t).settings.status = "gone";
      },
      // The gateway accepts calls for a gone subscription: refresh shows it.
      async (t: TestPush) =>
        expect(await t.push.refresh()).toMatchObject({ ok: true, value: { status: "gone" } }),
    ],
  ] as const) {
    it(`${name}: the foreground call flags repair; repair() fixes it within the renewal day`, async () => {
      const t = await on();
      breakIt(t);
      await detect(t);
      expect(t.push.state.attention).toBe("repair");
      expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
      expect(t.push.state.attention).toBeNull();
      const sub = only(t);
      expect(sub.settings.status).toBe("active");
      expect(sub.settings.preferences.categories).toEqual(["reply"]);
      expect(sub.endpoint).toBe(t.pushManager.subscription?.endpoint);
      expect(await t.push.sendTest()).toEqual({ ok: true, value: undefined });
    });
  }

  it("404 with a pending edit: refresh flags repair, repair re-creates and applies the edit", async () => {
    const t = await on();
    t.gateway.subs.clear();
    expect(await t.push.setCategories(["mention"])).toMatchObject({ reason: "needsRepair" });
    expect(await t.push.refresh()).toMatchObject({ ok: false, reason: "needsRepair" });
    expect(t.push.state.attention).toBe("repair");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(only(t).settings.preferences.categories).toEqual(["mention"]);
    expect(t.push.state).toMatchObject({
      attention: null,
      desired: { categories: ["mention"] },
      applied: { categories: ["mention"] },
    });
  });
});

describe("repair's re-create carries the record's preferences (M9)", () => {
  it("from/mutes set through withClient survive a 404 re-create", async () => {
    const t = await on();
    const id = t.push.state.applied?.id as string;
    const w = await t.push.withClient((client) =>
      client.modify(id, (cur) => ({
        preferences: { ...cur.preferences, from: "follows", public_mute_list: false },
      })),
    );
    expect(w.ok).toBe(true);
    t.gateway.subs.clear();
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    const body = t.gateway.bodies("POST", CREATE).at(-1) as {
      preferences: { from?: string; public_mute_list?: boolean; categories: string[] };
    };
    expect(body.preferences).toMatchObject({
      from: "follows",
      public_mute_list: false,
      categories: ["reply"],
    });
    expect(only(t).settings.preferences).toMatchObject({
      from: "follows",
      public_mute_list: false,
    });
  });

  it("preferences the gateway refuses fall back to the categories alone", async () => {
    const t = await on();
    t.gateway.subs.clear();
    t.gateway.failNext({ status: 400, code: "preference" }, { method: "POST", path: CREATE });
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(only(t).settings.preferences.categories).toEqual(["reply"]);
    const last = t.gateway.bodies("POST", CREATE).at(-1) as { preferences: object };
    expect(Object.keys(last.preferences)).toEqual(["categories"]);
  });
});

describe("pending edits across repair (m1)", () => {
  it("an unaccepted edit outlives an adoption: repair applies it", async () => {
    const t = await on();
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect(await t.push.setCategories(["mention"])).toMatchObject({ reason: "retryLater" });
    expect(t.push.state.attention).toBe("pending");
    // The browser moved; a newer subscription (edited elsewhere) already holds the endpoint.
    const next = t.pushManager.rotateEndpoint();
    const [r] = await t.store.listRecords();
    if (!r) {
      throw new Error("no record");
    }
    await t.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
      cur ? { ...cur, endpointNeedsUpdate: true } : undefined,
    );
    const holder = t.gateway.seed(t.signer.pubkey, next.endpoint, {
      generation: 2,
      preferences: { categories: ["repost"], from: "all", mutes: {}, public_mute_list: true },
    });
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.push.state.applied?.id).toBe(holder.id);
    expect(t.gateway.subs.get(holder.id)?.settings.preferences.categories).toEqual(["mention"]);
    expect(t.push.state).toMatchObject({ desired: { categories: ["mention"] }, attention: null });
  });
});

describe("autoRepair leaves pending changes to the user (M8)", () => {
  it("a follow-up (b) stays pending: no PATCH without a user action", async () => {
    const t = createTestPush({
      options: {
        upkeep: { autoRepair: "whenSignerReady" },
        presence: { state: () => "silent" },
      },
    });
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await idle(t.push);
    t.gateway.failNext("loseResponse", { method: "POST", path: CREATE });
    expect(await t.push.enable({ categories: ["reply"] })).toMatchObject({ reason: "retryLater" });
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect((await t.push.enable({ categories: ["reply", "mention"] })).ok).toBe(true);
    expect((await storedAccount(t, t.signer.pubkey))?.pending?.kind).toBe("followUp");
    // An endpoint origin change: upkeep flags repair, autoRepair runs.
    t.pushManager.endpointOrigin = "https://fcm.googleapis.com";
    t.pushManager.rotateEndpoint();
    const patches = t.gateway.bodies("PATCH").length;
    await t.push.handleMessage({ type: "nostr-push:endpoint-changed" });
    await tick();
    await idle(t.push);
    await tick();
    await idle(t.push);
    // Repaired (moved), but the follow-up waits for the user's repair().
    expect(new URL(only(t).endpoint).origin).toBe("https://fcm.googleapis.com");
    expect(t.gateway.bodies("PATCH")).toHaveLength(patches);
    expect(only(t).settings.preferences.categories).toEqual(["reply"]);
    expect(t.push.state.attention).toBe("pending");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(only(t).settings.preferences.categories).toEqual(["reply", "mention"]);
    expect(t.push.state.attention).toBeNull();
  });
});

describe("other accounts during repair (m9)", () => {
  it("an account whose record could not be moved gets attention repair at once", async () => {
    const a = fakeSigner();
    const b = fakeSigner();
    const signers = new Map<string, FakeSigner>([
      [a.pubkey, a],
      [b.pubkey, b],
    ]);
    const options: NostrPushOptions = { signer: (acct) => signers.get(acct) };
    const t = createTestPush({ signer: a, options });
    await t.push.start();
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable()).ok).toBe(true);
    await idle(t.push);
    // A new endpoint origin: B's bearer move is refused (it needs B's NIP-98).
    t.pushManager.endpointOrigin = "https://fcm.googleapis.com";
    t.pushManager.rotateEndpoint();
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect((await storedAccount(t, a.pubkey))?.attention).toBeUndefined();
    expect((await storedAccount(t, b.pubkey))?.attention).toBe("repair");
  });
});
