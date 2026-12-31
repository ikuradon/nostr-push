/** `optIn`: a site that offers `zap`, `quote` and `post`, at gateways that have them and at others. */
import {
  type CreateBody,
  finalizeEvent,
  type GatewayMetadata,
  getPublicKey,
  type NostrEvent,
  type Settings,
} from "@nostr-push/protocol";
import { sampleMetadata, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import {
  createTestPush,
  FakeGateway,
  FakeRelays,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { MESSAGE_CLICK } from "@nostr-push/sw/messages";
import { describe, expect, it } from "vitest";
import {
  createNostrPush,
  type NostrPush,
  type NotificationClick,
  type OptInChoice,
  optInCategories,
  type PublicCategory,
  updateAuthors,
} from "../src/manager/core-index.ts";
import { createNostrPush as createWithNip9a } from "../src/nip9a/index.ts";
import { verifyEvent } from "../src/verify.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const [A, B, C] = [alice, bob, carol].map(getPublicKey) as [string, string, string];
const ALL = ["zap", "quote", "post"];
const READ = "wss://read.example.com/";

const SUBS = /^\/v1\/subscriptions$/;
const SUB = /^\/v1\/subscriptions\/[^/]+$/;
const AUTHORS = /^\/v1\/subscriptions\/[^/]+\/authors$/;

const gatewayWith = (optIn: string[] | undefined, more: Partial<GatewayMetadata> = {}) =>
  new FakeGateway(undefined, {
    ...more,
    preferences: {
      ...sampleMetadata.preferences,
      ...(optIn ? { opt_in_categories: optIn } : {}),
    },
  });

/** A page of a site whose user has `choice`; the site changes it in place. */
const page = async (
  choice: OptInChoice | undefined,
  gateway = gatewayWith(ALL),
  over: Parameters<typeof createTestPush>[0] = {},
) => {
  const site = { choice };
  const t = createTestPush({
    gateway,
    signer: fakeSigner({ secretKey: alice }),
    ...over,
    options: { optIn: optInCategories(() => site.choice), ...over.options },
  });
  await t.push.start();
  await t.push.setAccount(A);
  await idle(t.push);
  return { ...t, site };
};
const stored = (t: TestPush) =>
  t.gateway.subs.get(t.push.state.applied?.id as string)?.settings as Settings;
const names = (bodies: unknown[]) =>
  bodies.map((b) => (b as CreateBody).preferences?.categories?.join(" "));
const listAt = (t: TestPush) => t.gateway.authors(t.push.state.applied?.id as string);
const list = (...authors: string[]) => ({ authors, replies: false, reposts: false });

describe("optIn", () => {
  it("what the user has on goes along with the create, as far as the gateway has it", async () => {
    const t = await page({ categories: ["zap", "quote", "post"] }, gatewayWith(["quote", "bell"]));
    expect(t.push.state.gateway).toMatchObject({
      categories: ["reply", "mention", "repost", "reaction"],
      optIn: ["quote"],
    });
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(names(t.gateway.bodies("POST", SUBS))).toEqual(["reply quote"]);
    // A gateway from before knows none of them, and is not asked.
    const old = await page({ categories: ["zap", "quote", "post"] }, gatewayWith(undefined));
    expect(old.push.state.gateway?.optIn).toEqual([]);
    expect((await old.push.enable()).ok).toBe(true);
    expect(names(old.gateway.bodies("POST", SUBS))).toEqual(["reply mention repost reaction"]);
  });

  it("a change of the other settings keeps them, and a switch needs one change", async () => {
    const t = await page({ categories: ["zap"] });
    await t.push.enable({ categories: ["reply"] });
    // The profile, for the address that zaps go to.
    expect(t.push.state.lists?.missing).toContain(0);
    await t.push.setCategories(["reply", "mention"]);
    await t.push.setFrom({ mention: "follows" });
    expect(names(t.gateway.bodies("PATCH", SUB))).toEqual([
      "reply mention zap",
      "reply mention zap",
    ]);

    const again = () => t.push.setCategories([...(t.push.state.desired?.categories ?? [])]);
    t.site.choice = { categories: ["quote"], zapFrom: "follows" };
    expect((await again()).ok).toBe(true);
    // Whoever is kept out as a mention does not come back as a quote.
    expect(stored(t).preferences).toMatchObject({
      categories: ["reply", "mention", "quote"],
      from: { mention: "follows", quote: "follows" },
    });
    t.site.choice = { categories: ["zap"], zapFrom: "follows" };
    await again();
    expect(stored(t).preferences).toMatchObject({
      categories: ["reply", "mention", "zap"],
      from: { mention: "follows", zap: "follows" },
    });
    expect(t.gateway.bodies("PATCH", SUB)).toHaveLength(4);
    // Nothing changed: nothing is signed for but the reading.
    const { prompts } = t.signer;
    await again();
    expect(t.gateway.bodies("PATCH", SUB)).toHaveLength(4);
    expect(t.signer.prompts).toBe(prompts + 1);
    t.site.choice = { categories: [] };
    await again();
    expect(stored(t).preferences).toMatchObject({
      categories: ["reply", "mention"],
      from: { mention: "follows" },
    });
  });

  it("an app that cannot tell now takes nothing away", async () => {
    const t = await page({ categories: ["zap", "quote"], zapFrom: "follows" });
    await t.push.enable({ categories: ["reply"] });
    t.site.choice = undefined;
    await t.push.setCategories(["mention"]);
    await t.push.setFrom({ mention: "follows" });
    expect(stored(t).preferences).toMatchObject({
      categories: ["mention", "zap", "quote"],
      from: { mention: "follows", quote: "follows", zap: "follows" },
    });
  });

  it("a gateway that has given a category up does not refuse the next change", async () => {
    const t = await page({ categories: ["quote"] });
    await t.push.enable({ categories: ["reply"] });
    await t.push.setFrom("follows");
    t.gateway.meta.preferences = { ...sampleMetadata.preferences, opt_in_categories: ["zap"] };
    await t.push.setGateway(t.gateway.origin);
    expect((await t.push.setCategories(["reply", "mention"])).ok).toBe(true);
    expect(stored(t).preferences).toMatchObject({
      categories: ["reply", "mention"],
      from: { reply: "follows" },
    });
  });

  it("`zap` among the ordinary categories, as an earlier draft had it, stays one", async () => {
    const gateway = gatewayWith(["zap", "quote"]);
    gateway.meta.preferences.categories = ["reply", "zap"];
    const t = await page({ categories: ["quote"] }, gateway);
    expect(t.push.state.gateway).toMatchObject({ categories: ["reply", "zap"], optIn: ["quote"] });
    await t.push.enable();
    await t.push.setCategories(["zap"]);
    expect(names(t.gateway.bodies("POST", SUBS))).toEqual(["reply zap quote"]);
    expect(names(t.gateway.bodies("PATCH", SUB))).toEqual(["zap quote"]);
  });

  it("the people for `post` are named after every create, and again when the gateway lacks some", async () => {
    const t = await page({ categories: ["post"], authors: { authors: [B, C], replies: true } });
    await t.push.enable({ categories: ["reply"] });
    expect(listAt(t)).toEqual({ authors: [B, C], replies: true, reposts: false });
    const before = t.push.state.applied?.id;

    // The registration ran out: `repair` makes a new one, which has no list.
    t.gateway.expire();
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.applied?.id).not.toBe(before);
    expect(stored(t).preferences.categories).toEqual(["reply", "post"]);
    expect(listAt(t)).toEqual({ authors: [B, C], replies: true, reposts: false });

    // The operator has deleted the lists.
    const sub = t.gateway.subs.get(t.push.state.applied?.id as string);
    delete sub?.authors;
    (sub as { settings: Settings }).settings.author_count = 0;
    await t.push.refresh();
    expect(listAt(t)).toMatchObject({ authors: [B, C] });

    const sent = t.gateway.bodies("PUT", AUTHORS).length;
    await t.push.refresh();
    await t.push.setCategories(["reply", "mention"]);
    expect(t.gateway.bodies("PUT", AUTHORS)).toHaveLength(sent);
    // Off: the gateway forgets them, and nobody names them to it any more.
    t.site.choice = { categories: [], authors: list(B) };
    await t.push.setCategories(["reply", "mention"]);
    expect(listAt(t)).toBeUndefined();
    expect(t.gateway.bodies("PUT", AUTHORS)).toHaveLength(sent);
  });

  it("a page that lost its memory names them anew, though the gateway holds as many", async () => {
    const before = await page({ categories: ["post"], authors: list(C) });
    await before.push.enable({ categories: ["reply"] });
    const { gateway, pushManager } = before;
    const t = await page({ categories: ["post"], authors: list(B) }, gateway, { pushManager });
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.gateway.subs.size).toBe(1);
    expect(listAt(t)).toEqual(list(B));
  });

  it("a registration that takes over the endpoint gets them too", async () => {
    const t = await page({ categories: ["post"], authors: list(B) });
    await t.push.enable({ categories: ["reply"] });
    // Another program of this device has registered the new endpoint, and nobody told the page.
    const next = t.pushManager.rotateEndpoint();
    for (const r of await t.store.listRecords()) {
      await t.store.updateRecord(r.gateway, r.sub, r.to, (cur) =>
        cur ? { ...cur, endpointNeedsUpdate: true } : undefined,
      );
    }
    const other = t.gateway.seed(A, next.endpoint);
    t.gateway.failNext({ status: 503, method: "PUT", path: AUTHORS });
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.applied?.id).toBe(other.id);
    expect(stored(t).preferences.categories).toEqual(["reply", "post"]);
    expect(listAt(t)).toEqual(list(B));
  });

  it("a list that did not arrive is a change left over, and `repair` brings it", async () => {
    const t = await page({ categories: ["post"], authors: list(B) });
    t.gateway.failNext({ status: 503, method: "PUT", path: AUTHORS });
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.push.state).toMatchObject({ status: "on", attention: "pending" });
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.attention).toBeNull();
    expect(listAt(t)).toEqual(list(B));
  });

  it("a change counts although the gateway does not take the people, who are left over", async () => {
    const limits = { ...sampleMetadata.limits, max_authors: 1 };
    const log: string[] = [];
    const t = await page({ categories: ["post"], authors: list(B) }, gatewayWith(ALL, { limits }), {
      options: { log: (op, summary) => log.push(`${op}: ${summary}`) },
    });
    await t.push.enable({ categories: ["reply"] });
    t.site.choice = { categories: ["post"], authors: list(B, C) };
    for (const categories of [["reply", "mention"], ["mention"]] as PublicCategory[][]) {
      expect((await t.push.setCategories(categories)).ok).toBe(true);
      expect(stored(t).preferences.categories).toEqual([...categories, "post"]);
      expect(t.push.state).toMatchObject({ applied: { categories }, attention: "pending" });
    }
    expect(log).toContain("optIn: refused gateway 400 too_many");
    // Where the people are all there is to do, the answer is about them.
    expect(await t.push.repair()).toMatchObject({
      ok: false,
      reason: "refused",
      gateway: { code: "too_many" },
    });
    expect(t.push.state.attention).toBe("pending");
    limits.max_authors = 2;
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.push.state.attention).toBeNull();
    expect(listAt(t)).toEqual(list(B, C));
  });

  it("a bell in a profile needs no signature", async () => {
    const t = await page({ categories: ["post"], authors: list(B) });
    await t.push.enable({ categories: ["reply"] });
    const bell = (authors: string[]) =>
      t.push.withClient((client) =>
        updateAuthors(client, t.push.state.applied?.id as string, { authors }),
      );
    const { prompts } = t.signer;
    expect((await bell([B, C])).ok).toBe(true);
    expect(t.signer.prompts).toBe(prompts);
    expect(listAt(t)).toEqual(list(B, C));
    expect(t.gateway.seen.at(-1)).toMatchObject({ method: "PUT", auth: "bearer" });
    // More than the gateway takes: said, and the list stays.
    expect(
      await bell(Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, "0"))),
    ).toMatchObject({ ok: false, reason: "refused", gateway: { code: "too_many" } });
    expect(listAt(t)).toEqual(list(B, C));
  });

  it("a gateway without `post` is never told whom the user wants to hear of", async () => {
    const t = await page({ categories: ["post"], authors: list(B) }, gatewayWith(["zap"]));
    await t.push.enable({ categories: ["reply"] });
    const out = await t.push.withClient((client) =>
      updateAuthors(client, t.push.state.applied?.id as string, list(B)),
    );
    // Not `needsRepair`, as a 404 would read: the registration is well.
    expect(out).toMatchObject({ ok: false, reason: "refused" });
    expect(t.gateway.bodies("PUT")).toEqual([]);
    expect(JSON.stringify(t.gateway.seen)).not.toContain(B);
  });
});

describe("a site that does not ask", () => {
  it("sends and shows the same at a gateway that has them as at one from before", async () => {
    const run = async (gateway: FakeGateway) => {
      const t = await page(undefined, gateway, { options: { optIn: undefined } as never });
      const lines: string[] = [];
      t.push.subscribe((s) => lines.push(JSON.stringify(s)));
      await t.push.enable();
      await t.push.setCategories(["reply", "zap"]);
      await t.push.setFrom("follows");
      await t.push.refresh();
      // Everything but what is drawn anew each time.
      const same = (key: string, value: unknown) =>
        ["id", "create_id", "endpoint", "keys", "expiresAt"].includes(key)
          ? key
          : typeof value === "string"
            ? value.replace(/subscriptions\/[^/]+/, "subscriptions/id")
            : value;
      return JSON.stringify([gateway.seen, lines.map((l) => JSON.parse(l))], same, 1);
    };
    expect(await run(gatewayWith(ALL))).toBe(await run(gatewayWith(undefined)));
  });
});

describe("clicks", () => {
  const event = (sk: Uint8Array, kind: number, tags: string[][]): NostrEvent =>
    finalizeEvent({ kind, created_at: 1_764_719_990, tags, content: "hello" }, sk);
  const NOTE = "ab".repeat(32);
  const quote = event(carol, 1, [
    ["p", A],
    ["q", NOTE, "", A],
  ]);
  const post = event(bob, 1, []);
  const repost = event(bob, 6, [["e", NOTE]]);
  const stranger = event(carol, 1, []);

  const click = async (e: NostrEvent, category: string, options = {}) => {
    const relays = new FakeRelays().set(READ, { events: [quote, post, repost, stranger] });
    const t = await page({ categories: ["quote", "post"], authors: list(B) }, undefined, {
      relays,
      options: { relays: [READ], ...options },
    });
    const clicks: NotificationClick[] = [];
    const synced: string[] = [];
    t.push.onNotificationClick((c) => void clicks.push(c));
    t.push.on("sync", ({ account }) => synced.push(account));
    t.serviceWorker.post({
      type: MESSAGE_CLICK,
      notification: {
        gateway: t.gateway.origin,
        sub: "sub-1",
        to: A,
        type: "event",
        id: e.id,
        kind: e.kind,
        category,
      },
    });
    await expect.poll(() => clicks.length).toBe(1);
    return { ...(clicks[0] as NotificationClick), synced };
  };

  it("open the quote, the new post, and what somebody reposted", async () => {
    expect(await click(quote, "quote")).toMatchObject({
      category: "quote",
      verified: { event: { id: quote.id } },
      target: { id: quote.id, relation: "self" },
    });
    expect(await click(post, "post")).toMatchObject({
      target: { id: post.id, relation: "self" },
    });
    expect(await click(repost, "post")).toMatchObject({
      target: { id: NOTE, relation: "referenced" },
    });
  });

  it("a post of somebody the user did not name opens nothing", async () => {
    for (const [e, category] of [
      [stranger, "post"],
      // A quote names the user.
      [stranger, "quote"],
    ] as const) {
      const c = await click(e, category);
      expect(c).toMatchObject({ failure: "invalid", synced: [A] });
      expect(c.target).toBeUndefined();
    }
  });

  it("neither does any post while the app cannot tell whom they named", async () => {
    const optIn = optInCategories(() => undefined);
    expect(await click(post, "post", { optIn })).toMatchObject({ failure: "invalid" });
  });

  it("for a site that does not ask they stay generic", async () => {
    const c = await click(quote, "quote", { optIn: undefined });
    expect(c).toMatchObject({ failure: "invalid", synced: [A] });
  });
});

describe("the entries", () => {
  it.each([
    ["/manager/core", createNostrPush],
    ["/nip9a", createWithNip9a],
  ] as [string, typeof createNostrPush][])("%s takes the option", async (_name, create) => {
    const gateway = gatewayWith(ALL);
    const t = createTestPush({ gateway });
    const push: NostrPush = create({
      gateway: gateway.origin,
      verifier: verifyEvent,
      signer: t.signer,
      store: t.store,
      optIn: optInCategories(() => ({ categories: ["zap"] })),
      platform: {
        support: () => "supported",
        serviceWorker: t.serviceWorker,
        notification: t.notification,
        fetch: gateway.fetch,
      },
    });
    await push.setAccount(t.signer.pubkey);
    await push.setGateway(gateway.origin);
    expect(push.state.gateway?.optIn).toEqual(ALL);
    expect((await push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(names(gateway.bodies("POST", SUBS))).toEqual(["reply zap"]);
    push.dispose();
  });
});
