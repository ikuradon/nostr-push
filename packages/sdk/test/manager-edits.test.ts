/** Manager edits, pending kinds and adoption (design §5.4), refresh, bearer calls, withClient. */
import { sampleContactList } from "@nostr-push/protocol/fixtures";
import { createTestPush, type TestPush } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { NostrPushError, subscribeWithKey } from "../src/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const ONE = /^\/v1\/subscriptions\/[^/]+$/;

const ready = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  return t;
};

const on = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = await ready(over);
  expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
  return t;
};

const subOf = (t: TestPush) => {
  const id = t.push.state.applied?.id as string;
  const sub = t.gateway.subs.get(id);
  if (!sub) {
    throw new Error("no subscription at the gateway");
  }
  return sub;
};

describe("edits", () => {
  it("while off: stored locally (value null, no network); enable then uses them", async () => {
    const t = await ready();
    const seen = t.gateway.seen.length;
    expect(await t.push.setCategories(["mention", "repost"])).toEqual({ ok: true, value: null });
    expect(t.gateway.seen.length).toBe(seen);
    expect(t.push.state.desired).toEqual({ categories: ["mention", "repost"], dm: false });
    expect(await t.push.enable()).toMatchObject({
      ok: true,
      value: { categories: ["mention", "repost"] },
    });
  });

  it("while on: PATCH keeps the other preference members", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = "follows";
    const r2 = await t.push.setCategories(["mention"]);
    expect(r2).toMatchObject({ ok: true, value: { categories: ["mention"] } });
    const body = t.gateway.bodies("PATCH", ONE).at(-1) as {
      preferences: { from: string; categories: string[] };
    };
    expect(body.preferences).toMatchObject({ from: "follows", categories: ["mention"] });
    expect(t.push.state.applied?.categories).toEqual(["mention"]);
    expect(t.push.state.attention).toBeNull();
  });

  it("a failed PATCH leaves the edit pending (a); the next edit applies it", async () => {
    const t = await on();
    t.gateway.failNext("network", { method: "PATCH" });
    expect(await t.push.setCategories(["mention"])).toMatchObject({
      ok: false,
      reason: "retryLater",
    });
    expect(t.push.state).toMatchObject({
      attention: "pending",
      desired: { categories: ["mention"] },
      applied: { categories: ["reply"] },
    });
    // refresh adopts the gateway's values except the pending field.
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.desired?.categories).toEqual(["mention"]);
    expect(t.push.state.attention).toBe("pending");
    expect(await t.push.setCategories(["mention", "repost"])).toMatchObject({ ok: true });
    expect(t.push.state.attention).toBeNull();
    expect(subOf(t).settings.preferences.categories).toEqual(["mention", "repost"]);
  });

  it("a pending edit is also applied by repair()", async () => {
    const t = await on();
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    await t.push.setCategories(["repost"]);
    expect(t.push.state.attention).toBe("pending");
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    expect(t.push.state.attention).toBeNull();
    expect(subOf(t).settings.preferences.categories).toEqual(["repost"]);
  });

  it("a create follow-up L1 could not do is pending (b): refresh keeps it, only repair applies it", async () => {
    const t = await ready();
    // The first create's response is lost; the retry reuses its create_id (200, generation 1),
    // and the PATCH of the differences fails.
    t.gateway.failNext("loseResponse", { method: "POST", path: CREATE });
    expect(await t.push.enable({ categories: ["reply"] })).toMatchObject({ reason: "retryLater" });
    expect(t.pushManager.subscription).not.toBeNull(); // kept after a transient failure
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect(await t.push.enable({ categories: ["reply", "mention"] })).toMatchObject({ ok: true });
    expect(t.gateway.subs.size).toBe(1);
    expect(t.push.state).toMatchObject({
      status: "on",
      attention: "pending",
      desired: { categories: ["reply", "mention"] },
      applied: { categories: ["reply"] },
    });
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.attention).toBe("pending");
    expect(subOf(t).settings.preferences.categories).toEqual(["reply"]);
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.attention).toBeNull();
    expect(subOf(t).settings.preferences.categories).toEqual(["reply", "mention"]);
  });

  it("refused while off: refresh, repair, sendTest → notEnabled; updateLists keeps lists (ok null)", async () => {
    const t = await ready();
    for (const r of [await t.push.refresh(), await t.push.repair(), await t.push.sendTest()]) {
      expect(r).toMatchObject({ ok: false, reason: "refused", detail: "notEnabled" });
    }
    expect(await t.push.updateLists([])).toEqual({ ok: true, value: null });
  });
});

describe("adoption (design §5.4)", () => {
  it("a 200 re-create of another (edited) subscription is adopted when enable has no explicit choice", async () => {
    const t = await ready();
    // The gateway already holds this endpoint for the account, edited elsewhere (generation 2).
    await t.push.setGateway(t.gateway.origin);
    const { subscription } = await subscribeWithKey(t.pushManager, t.gateway.meta.vapid_public_key);
    t.gateway.seed(t.signer.pubkey, subscription.endpoint, {
      generation: 2,
      preferences: { categories: ["repost"], from: "all", mutes: {}, public_mute_list: true },
    });
    expect(await t.push.enable()).toMatchObject({ ok: true, value: { categories: ["repost"] } });
    expect(t.push.state.desired).toEqual({ categories: ["repost"], dm: false });
    expect(t.gateway.bodies("PATCH", ONE)).toHaveLength(0);
  });

  it("with an explicit choice the choice is PATCHed onto the adopted subscription", async () => {
    const t = await ready();
    await t.push.setGateway(t.gateway.origin);
    const { subscription } = await subscribeWithKey(t.pushManager, t.gateway.meta.vapid_public_key);
    t.gateway.seed(t.signer.pubkey, subscription.endpoint, {
      generation: 2,
      preferences: { categories: ["repost"], from: "all", mutes: {}, public_mute_list: true },
    });
    expect(await t.push.enable({ categories: ["reply"] })).toMatchObject({
      ok: true,
      value: { categories: ["reply"] },
    });
    expect(t.gateway.bodies("PATCH", ONE)).toHaveLength(1);
  });
});

describe("refresh", () => {
  it("adopts settings changed elsewhere", async () => {
    const t = await on();
    subOf(t).settings.preferences.categories = ["reaction"];
    expect(await t.push.refresh()).toMatchObject({ ok: true, value: { categories: ["reaction"] } });
    expect(t.push.state.desired?.categories).toEqual(["reaction"]);
  });

  it("non-interactive only with a silent signer", async () => {
    const t = await on();
    const prompts = t.signer.prompts;
    expect(await t.push.refresh({ interactive: false })).toMatchObject({
      ok: false,
      reason: "signerUnavailable",
      detail: "notSilent",
    });
    expect(t.signer.prompts).toBe(prompts);
    const silent = await on({ options: { presence: { state: () => "silent" } } });
    expect((await silent.push.refresh({ interactive: false })).ok).toBe(true);
  });
});

describe("bearer calls", () => {
  it("sendTest and updateLists use the bearer token, never the signer", async () => {
    const t = await on();
    const prompts = t.signer.prompts;
    expect(await t.push.sendTest()).toEqual({ ok: true, value: undefined });
    expect(t.signer.prompts).toBe(prompts);
    // A public mute list (needed: the gateway applies it by default) of the account.
    const { created_at, content } = sampleContactList();
    const list = await t.signer.signEvent({ kind: 10000, created_at, tags: [], content });
    const prompted = t.signer.prompts;
    expect(await t.push.updateLists([list])).toMatchObject({
      ok: true,
      value: { outcome: "ok", sent: [10000] },
    });
    expect(t.gateway.lists(subOf(t).settings.id).map((l) => l.id)).toEqual([list.id]);
    expect(t.signer.prompts).toBe(prompted);
    expect(t.gateway.seen.slice(-2).map((s) => [s.method, s.auth])).toEqual([
      ["POST", "bearer"],
      ["POST", "bearer"],
    ]);
  });

  it("an invalid token needs repair", async () => {
    const t = await on();
    subOf(t).token = "rotated-elsewhere";
    expect(await t.push.sendTest()).toMatchObject({
      ok: false,
      reason: "needsRepair",
      action: "repair",
      gateway: { status: 401, code: "invalid_token" },
    });
  });
});

describe("withClient (design §9.3)", () => {
  it("runs under the lock with the bound client; commit stores only sub/applied", async () => {
    const t = await on();
    const r = await t.push.withClient(async (client, ctx) => {
      expect(ctx.account).toBe(t.signer.pubkey);
      const list = await client.list();
      const applied = {
        ...(t.push.state.applied as NonNullable<typeof t.push.state.applied>),
        categories: ["zap" as const],
      };
      // biome-ignore lint/suspicious/noExplicitAny: enabled/epoch must be ignored
      expect(await ctx.commit({ applied, enabled: false, epoch: 99 } as any)).toBe(true);
      return list.length;
    });
    expect(r).toEqual({ ok: true, value: 1 });
    expect(t.push.state.status).toBe("on");
    expect(t.push.state.applied?.categories).toEqual(["zap"]);
  });

  it("commit fails after a disable; errors become outcomes", async () => {
    const t = await on();
    let disabling: Promise<unknown> = Promise.resolve();
    const r = await t.push.withClient(async (_client, ctx) => {
      // The intent is written without the lock; the rest of disable waits for it.
      disabling = t.push.disable();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return ctx.commit({ sub: "x" });
    });
    expect(r).toEqual({ ok: true, value: false });
    expect(await disabling).toMatchObject({ ok: true });
    const e = await t.push.withClient(async () => {
      throw new NostrPushError(429, { error: "rate" });
    });
    expect(e).toMatchObject({ ok: false, reason: "retryLater" });
  });
});
