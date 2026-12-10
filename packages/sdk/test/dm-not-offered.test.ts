/**
 * A gateway that does not offer DM (`dm` missing from `preferences.categories`, for example a
 * reference gateway without a read policy): the manager never sends `dm` there, and a `dm`
 * stored from before is removed by the next edit.
 */
import { createTestPush, FakeGateway, idle, type TestPush } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { subscribeWithKey } from "../src/index.ts";

const CREATE = /^\/v1\/subscriptions$/;
const ONE = /^\/v1\/subscriptions\/[^/]+$/;

const noDmGateway = (): FakeGateway => {
  const g = new FakeGateway();
  g.meta.preferences = {
    ...g.meta.preferences,
    categories: g.meta.preferences.categories.filter((c) => c !== "dm"),
  };
  return g;
};

const ready = async (gateway: FakeGateway): Promise<TestPush> => {
  const t = createTestPush({ gateway });
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

const sentCategories = (t: TestPush): (string[] | undefined)[] =>
  [...t.gateway.bodies("POST", CREATE), ...t.gateway.bodies("PATCH", ONE)].map(
    (b) => (b as { preferences?: { categories?: string[] } }).preferences?.categories,
  );

describe("gateway without dm", () => {
  it("dmOffered is false; a consent sends no dm and desired.dm stays false", async () => {
    const t = await ready(noDmGateway());
    expect(t.push.state.gateway).toMatchObject({
      dmOffered: false,
      categories: ["reply", "mention", "repost", "reaction"],
    });
    const on = await t.push.enable({ categories: ["reply"], dm: t.push.createDmConsent() });
    expect(on).toMatchObject({ ok: true, value: { categories: ["reply"], dm: false } });
    expect(await t.push.setDm(t.push.createDmConsent())).toMatchObject({
      ok: true,
      value: { dm: false },
    });
    expect(t.push.state.desired).toEqual({ categories: ["reply"], dm: false });
    expect(t.push.state.applied).toMatchObject({ dm: false });
    expect(t.push.state.attention).toBeNull();
    expect(sentCategories(t).flat()).not.toContain("dm");
  });

  it("a dm stored at the gateway shows as applied until the next edit removes it", async () => {
    const t = await ready(noDmGateway());
    await t.push.setGateway(t.gateway.origin);
    const { subscription } = await subscribeWithKey(t.pushManager, t.gateway.meta.vapid_public_key);
    t.gateway.seed(t.signer.pubkey, subscription.endpoint, {
      generation: 2,
      preferences: { categories: ["repost", "dm"], from: "all", mutes: {}, public_mute_list: true },
    });
    expect((await t.push.enable()).ok).toBe(true);
    // What the gateway stores; it delivers no DM (its diagnostics report `dm: "none"`).
    expect(t.push.state.applied).toMatchObject({ categories: ["repost"], dm: true });
    expect((await t.push.setCategories(["reply"])).ok).toBe(true);
    expect(t.gateway.bodies("PATCH", ONE)).toEqual([
      expect.objectContaining({ preferences: expect.objectContaining({ categories: ["reply"] }) }),
    ]);
    expect(t.push.state.desired).toEqual({ categories: ["reply"], dm: false });
    expect(t.push.state.applied).toMatchObject({ categories: ["reply"], dm: false });
  });
});
