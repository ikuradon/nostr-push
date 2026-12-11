/** The sender filter (`setFrom`, `enable({ from })`): design 259 §2.1. */
import { sampleMetadata } from "@nostr-push/protocol/fixtures";
import { createTestPush, FakeGateway, type TestPush } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { normalize, STATE_KEY } from "../src/manager/state.ts";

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
  expect((await t.push.enable({ categories: ["reply", "reaction"] })).ok).toBe(true);
  return t;
};

const subOf = (t: TestPush) => {
  const sub = t.gateway.subs.get(t.push.state.applied?.id as string);
  if (!sub) {
    throw new Error("no subscription at the gateway");
  }
  return sub;
};

type Prefs = { preferences: { from?: unknown; categories?: string[]; mutes?: unknown } };

describe("setFrom", () => {
  it("throws TypeError for values outside all/follows (also none) and for dm or unknown keys", async () => {
    const t = await ready();
    for (const bad of [
      "none",
      { reply: "none" },
      "followers",
      "x",
      1,
      null,
      { dm: "follows" },
      { reply: "x" },
      { foo: "all" },
    ]) {
      expect(() => t.push.setFrom(bad as never)).toThrow(TypeError);
    }
    expect(() => t.push.enable({ from: "nobody" as never })).toThrow(TypeError);
    expect(() => t.push.enable({ from: { reaction: "none" } as never })).toThrow(TypeError);
    expect(t.push.state.gateway?.fromValues).toEqual(["all", "follows"]);
  });

  it("while on: PATCH sends the map and keeps the other members", async () => {
    const t = await on();
    subOf(t).settings.preferences.mutes = { pubkeys: ["a".repeat(64)] };
    const r = await t.push.setFrom({ reaction: "follows", reply: "all" });
    expect(r).toMatchObject({ ok: true, value: { from: { reaction: "follows" } } });
    const body = t.gateway.bodies("PATCH", ONE).at(-1) as Prefs;
    expect(body.preferences).toMatchObject({
      from: { reaction: "follows" },
      categories: ["reply", "reaction"],
      mutes: { pubkeys: ["a".repeat(64)] },
    });
    expect(t.push.state.applied?.from).toEqual({ reaction: "follows" });
    expect(t.push.state.desired?.from).toEqual({ reaction: "follows" });
    // Back to all everywhere: "all" on the wire, nothing in the state.
    expect((await t.push.setFrom("all")).ok).toBe(true);
    expect((t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences.from).toBe("all");
    expect(t.push.state.applied?.from).toBeUndefined();
    expect(t.push.state.desired?.from).toBeUndefined();
  });

  it("a single value applies to every advertised public category (others are refused by the gateway)", async () => {
    const t = await on();
    expect((await t.push.setFrom("follows")).ok).toBe(true);
    const sent = (t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences.from as object;
    const advertised = t.gateway.meta.preferences.categories.filter((c) => c !== "dm");
    expect(Object.keys(sent).sort()).toEqual([...advertised].sort());
    expect(t.push.state.applied?.from?.zap).toBeUndefined();
    expect(t.push.state.applied?.from?.reply).toBe("follows");
    const u = await ready();
    expect((await u.push.enable({ categories: ["reply"], from: "follows" })).ok).toBe(true);
    const created = (u.gateway.bodies("POST", CREATE).at(-1) as Prefs).preferences.from as object;
    expect(Object.keys(created).sort()).toEqual([...advertised].sort());
  });

  it("a string from set by another client survives refresh and a re-create (advertised keys only)", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = "follows";
    expect((await t.push.refresh()).ok).toBe(true);
    t.gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.applied?.from?.reply).toBe("follows");
  });

  it("a pending all stays pending across refresh and wins over the carried filter in a re-create", async () => {
    const t = await on();
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect((await t.push.setFrom("all")).ok).toBe(false);
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.attention).toBe("pending");
    expect(t.push.state.desired?.from).toBeUndefined();
    t.gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    const created = t.gateway.bodies("POST", CREATE).at(-1) as Prefs;
    expect(created.preferences.from).toBe("all");
    expect(t.push.state.applied?.from).toBeUndefined();
  });

  it("the same filter again sends no PATCH", async () => {
    const t = await on();
    await t.push.setFrom({ reply: "follows" });
    const n = t.gateway.bodies("PATCH", ONE).length;
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    expect(t.gateway.bodies("PATCH", ONE).length).toBe(n);
  });

  it("a value the gateway does not offer is refused (notOffered), nothing stored or sent", async () => {
    // An older gateway still advertising `none`: the SDK never offers it.
    const gateway = new FakeGateway(undefined, {
      preferences: { ...sampleMetadata.preferences, from: ["all", "none"] },
    });
    const t = await on({ gateway });
    const n = t.gateway.seen.length;
    expect(await t.push.setFrom({ reply: "follows" })).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "notOffered",
    });
    expect(t.gateway.seen.length).toBe(n);
    expect(t.push.state.desired?.from).toBeUndefined();
    expect(t.push.state.gateway?.fromValues).toEqual(["all"]);
    expect((await t.push.setFrom({ reply: "all" })).ok).toBe(true);
  });

  it("while off: stored locally (value null); enable sends it in the create", async () => {
    const t = await ready();
    const seen = t.gateway.seen.length;
    expect(await t.push.setFrom({ mention: "follows" })).toEqual({ ok: true, value: null });
    expect(t.gateway.seen.length).toBe(seen);
    expect(t.push.state.desired?.from).toEqual({ mention: "follows" });
    expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
    const body = t.gateway.bodies("POST", CREATE).at(-1) as Prefs;
    expect(body.preferences.from).toEqual({ mention: "follows" });
    expect(t.push.state.applied?.from).toEqual({ mention: "follows" });
  });

  it("enable({ from }) sends it; without it no from is sent", async () => {
    const t = await ready();
    expect((await t.push.enable({ categories: ["reply"], from: { reply: "follows" } })).ok).toBe(
      true,
    );
    expect((t.gateway.bodies("POST", CREATE).at(-1) as Prefs).preferences.from).toEqual({
      reply: "follows",
    });
    const u = await ready();
    expect((await u.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect((u.gateway.bodies("POST", CREATE).at(-1) as Prefs).preferences.from).toBeUndefined();
  });

  it("enable({ from }) while already on is an edit (PATCH)", async () => {
    const t = await on();
    expect((await t.push.enable({ from: { reply: "follows" } })).ok).toBe(true);
    expect((t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences.from).toEqual({
      reply: "follows",
    });
  });

  it("a failed PATCH stays pending; refresh keeps it; repair applies it", async () => {
    const t = await on();
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(false);
    expect(t.push.state).toMatchObject({
      attention: "pending",
      desired: { from: { reply: "follows" } },
    });
    expect(t.push.state.applied?.from).toBeUndefined();
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.desired?.from).toEqual({ reply: "follows" });
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.attention).toBeNull();
    expect(subOf(t).settings.preferences.from).toEqual({ reply: "follows" });
  });

  it("a category edit keeps a string from set by another client as it is", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = "follows";
    expect((await t.push.setCategories(["reply"])).ok).toBe(true);
    expect((t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences.from).toBe("follows");
    // refresh reads it into the per-category map
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied?.from?.reply).toBe("follows");
    expect(t.push.state.desired?.from?.mention).toBe("follows");
  });

  it("repair's re-create carries the chosen filter", async () => {
    const t = await on();
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    t.gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    const body = t.gateway.bodies("POST", CREATE).at(-1) as Prefs;
    expect(body.preferences.from).toEqual({ reply: "follows" });
  });

  it("a legacy none an older gateway holds reads as the category off, and stays off on edits", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = { reaction: "none" as never };
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied).toMatchObject({ categories: ["reply"] });
    expect(t.push.state.applied?.from).toBeUndefined();
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    expect((t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences).toMatchObject({
      categories: ["reply"],
      from: { reply: "follows" },
    });
  });

  it("checking a category an older gateway holds with a legacy none turns it on", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = { reaction: "none" as never, reply: "follows" };
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["reply"]);
    const n = t.gateway.bodies("PATCH", ONE).length;
    expect((await t.push.setCategories(["reply", "reaction"])).ok).toBe(true);
    const sent = t.gateway.bodies("PATCH", ONE);
    expect(sent.length).toBe(n + 1);
    expect((sent.at(-1) as Prefs).preferences).toMatchObject({
      categories: ["reply", "reaction"],
      from: { reply: "follows" },
    });
    expect(t.push.state.applied).toMatchObject({ categories: ["reply", "reaction"] });
  });

  it("never sends a legacy none back: another category edit and a repair re-create", async () => {
    const t = await on();
    subOf(t).settings.preferences.from = { reaction: "none" as never };
    expect((await t.push.refresh()).ok).toBe(true);
    expect((await t.push.setCategories(["reply", "mention"])).ok).toBe(true);
    const patch = (t.gateway.bodies("PATCH", ONE).at(-1) as Prefs).preferences;
    expect(patch).toMatchObject({ categories: ["reply", "mention"], from: {} });
    subOf(t).settings.preferences.from = { mention: "none" as never };
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["reply"]);
    t.gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    const created = (t.gateway.bodies("POST", CREATE).at(-1) as Prefs).preferences;
    expect(JSON.stringify(created)).not.toContain("none");
    expect(created.categories).not.toContain("mention");
  });

  it("FakeGateway, like the gateway, stores a legacy none sent in a PATCH as the category off", async () => {
    const t = await on();
    const sub = subOf(t);
    const res = await t.push.withClient((client) =>
      client.modify(sub.settings.id, (cur) => ({
        preferences: { ...cur.preferences, from: { reaction: "none" as never } },
      })),
    );
    expect(res.ok).toBe(true);
    expect(subOf(t).settings.preferences).toMatchObject({ categories: ["reply"], from: {} });
  });
});

describe("a legacy none stored by an earlier SDK", () => {
  const ACCOUNT = "a".repeat(64);
  const load = (account: Record<string, unknown>) =>
    normalize({ accounts: { [ACCOUNT]: account } }).accounts[ACCOUNT];

  it("becomes the category off: left out of the chosen categories, its entry dropped", () => {
    expect(
      load({
        enabled: true,
        desired: {
          categories: ["reply", "reaction"],
          dm: false,
          from: { reaction: "none", reply: "follows" },
        },
        applied: {
          id: "s",
          categories: ["reply", "reaction"],
          dm: false,
          from: { reaction: "none" },
        },
      }),
    ).toMatchObject({
      desired: { categories: ["reply"], dm: false, from: { reply: "follows" } },
      applied: { categories: ["reply"] },
    });
  });

  it("without chosen categories: what the gateway holds (else every public one) minus the off ones", () => {
    expect(
      load({
        enabled: true,
        desired: { dm: false, from: { reply: "none" } },
        applied: { id: "s", categories: ["reply"], dm: false },
      })?.desired,
    ).toEqual({ categories: [], dm: false, from: {} });
    expect(
      load({ enabled: false, desired: { dm: false, from: { zap: "none" } } })?.desired,
    ).toEqual({
      categories: ["reply", "mention", "repost", "reaction"],
      dm: false,
      from: {},
    });
  });

  it("an edit of the filter not yet accepted sends the categories too", () => {
    expect(
      load({
        enabled: true,
        desired: { dm: false, from: { mention: "none" } },
        applied: { id: "s", categories: ["reply", "mention"], dm: false },
        pending: { kind: "edit", fields: ["from"] },
      }),
    ).toMatchObject({
      desired: { categories: ["reply"], from: {} },
      pending: { kind: "edit", fields: ["from", "categories"] },
    });
  });

  it("the next page applies it: the pending edit turns the category off at the gateway", async () => {
    const t = await on();
    const stored = (await t.store.getValue(STATE_KEY)) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    const account = stored.accounts[t.signer.pubkey] as Record<string, unknown>;
    account.desired = { categories: ["reply", "reaction"], dm: false, from: { reaction: "none" } };
    account.pending = { kind: "edit", fields: ["from"] };
    account.attention = "pending";
    await t.store.setValue(STATE_KEY, stored);
    const t2 = createTestPush({
      gateway: t.gateway,
      store: t.store,
      pushManager: t.pushManager,
      signer: t.signer,
    });
    await t2.push.start();
    await t2.push.setAccount(t2.signer.pubkey);
    expect((await t2.push.repair()).ok).toBe(true);
    expect(subOf(t2).settings.preferences).toMatchObject({ categories: ["reply"], from: "all" });
    expect(t2.push.state).toMatchObject({ attention: null, desired: { categories: ["reply"] } });
  });
});
