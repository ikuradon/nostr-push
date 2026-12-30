/** `relaySources`: a site that wants the relays of its users read, at a gateway that does so. */
import { finalizeEvent, generateSecretKey, type Settings } from "@nostr-push/protocol";
import {
  createTestPush,
  FakeGateway,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";

const SUBS = /^\/v1\/subscriptions$/;
const SUB = /^\/v1\/subscriptions\/[^/]+$/;
const LISTS = /^\/v1\/subscriptions\/[^/]+\/lists$/;

const general = () =>
  new FakeGateway(undefined, {
    watches_external: true,
    attached_relays: [],
    fallback_relays: ["wss://relay.example.org/"],
  });
const both = { nip65Read: true, fallback: true };

const on = async (over: Parameters<typeof createTestPush>[0]) => {
  const sk = generateSecretKey();
  const t = createTestPush({ signer: fakeSigner({ secretKey: sk }), ...over });
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  const list = finalizeEvent(
    {
      kind: 10002,
      created_at: 1700000000,
      tags: [["r", "wss://mine.example.com/"]],
      content: "",
    },
    sk,
  );
  return { ...t, list };
};
const stored = (t: TestPush) =>
  t.gateway.subs.get(t.push.state.applied?.id as string)?.settings as Settings;

describe("relaySources", () => {
  it("turns the sources on with the create, and sends the user's kind 10002 along", async () => {
    const t = await on({ gateway: general(), options: { relaySources: both } });
    await t.push.updateLists([t.list]);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    await idle(t.push);
    expect(t.gateway.bodies("POST", SUBS)).toMatchObject([
      { relays: { nip65_read: true, fallback: true } },
    ]);
    expect(stored(t).relays).toMatchObject({ nip65_read: true, fallback: true });
    expect(t.gateway.bodies("POST", LISTS)).toEqual([{ lists: [t.list] }]);
    expect(t.push.state.lists).toMatchObject({ held: [{ kind: 10002 }], missing: [10000] });
  });

  it("nothing is sent unless the site asks, nor to a gateway that reads its own relays only", async () => {
    for (const over of [{ gateway: general() }, { options: { relaySources: both } }]) {
      const t = await on(over);
      await t.push.updateLists([t.list]);
      await t.push.enable({ categories: ["reply"] });
      await t.push.setCategories(["reply", "mention"]);
      await idle(t.push);
      for (const body of [...t.gateway.bodies("POST", SUBS), ...t.gateway.bodies("PATCH", SUB)]) {
        expect(body).not.toHaveProperty("relays");
      }
      expect(t.gateway.bodies("POST", LISTS)).toEqual([]);
    }
  });

  it("who was on before gets them with their next change, not by themselves", async () => {
    const before = await on({ gateway: general() });
    await before.push.enable({ categories: ["reply"] });
    const shared = {
      gateway: before.gateway,
      signer: before.signer,
      store: before.store,
      pushManager: before.pushManager,
    };
    const t = createTestPush({ ...shared, options: { relaySources: { nip65Read: true } } });
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await idle(t.push);
    expect(t.gateway.bodies("PATCH", SUB)).toEqual([]);
    await t.push.setCategories(["reply", "mention"]);
    expect(t.gateway.bodies("PATCH", SUB)).toMatchObject([
      { relays: { nip65_read: true, fallback: false } },
    ]);
    // Once is enough.
    await t.push.setCategories(["reply"]);
    expect(t.gateway.bodies("PATCH", SUB)[1]).not.toHaveProperty("relays");
    expect(stored(t).relays).toMatchObject({ nip65_read: true, fallback: false });
  });
});
