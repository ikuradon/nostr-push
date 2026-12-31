/** Relays that call the push server (NIP-9A), as an app and its user see them. */
import { firstTag, KIND, type NostrEvent, tagValues } from "@nostr-push/protocol";
import {
  createFakeGateway,
  createTestNip9aPush,
  createTestPush,
  type FakeRelayBehaviour,
  type FakeSigner,
  fakeRelays,
  fakeSigner,
  idle,
  type TestNip9aPush,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import {
  createNostrPush,
  NIP9A_STATEMENTS,
  type OptInCategory,
  optInCategories,
} from "../src/nip9a/index.ts";
import { verifyEvent } from "../src/verify.ts";

const A = "wss://a.example.net/";
const B = "wss://b.example.net/";
const PLAIN = "wss://plain.example.net/";
const DAY_MS = 86_400_000;
const calls = (more: FakeRelayBehaviour = {}): FakeRelayBehaviour => ({
  nip11: { supported_nips: [1, 11, "9a"] },
  ...more,
});

/** A signer that counts what it signed, by kind, and can refuse or hang from the n-th on. */
const counting = (): FakeSigner & {
  signed: number[];
  stopAfter?: number;
  how?: "reject" | "hang";
} => {
  const inner = fakeSigner();
  const signer = Object.assign(Object.create(inner) as FakeSigner, {
    signed: [] as number[],
    getPublicKey: () => inner.getPublicKey(),
    signEvent: async (t: Parameters<FakeSigner["signEvent"]>[0]): Promise<NostrEvent> => {
      const s = signer as ReturnType<typeof counting>;
      if (s.stopAfter !== undefined && s.signed.length >= s.stopAfter) {
        if (s.how === "hang") {
          return new Promise(() => {});
        }
        throw new Error("user rejected");
      }
      s.signed.push(t.kind);
      return inner.signEvent(t);
    },
  });
  return signer as ReturnType<typeof counting>;
};

const rested = async (t: TestNip9aPush): Promise<void> => {
  await idle(t.push);
  for (let quiet = 0; quiet < 3; ) {
    await new Promise((r) => setTimeout(r, 5));
    quiet = t.push.state.busy === null && !t.push.state.nip9a?.busy ? quiet + 1 : 0;
  }
};

type Over = NonNullable<Parameters<typeof createTestNip9aPush>[0]>;

/** Push is on, for replies and mentions, with these read relays. */
const enabled = async (
  relays: Record<string, FakeRelayBehaviour>,
  over: Over = {},
): Promise<TestNip9aPush & { signer: ReturnType<typeof counting> }> => {
  const signer = (over.signer ?? counting()) as ReturnType<typeof counting>;
  const t = createTestNip9aPush({
    relays: fakeRelays(relays),
    ...over,
    signer,
    options: { relays: Object.keys(relays), ...over.options },
  });
  await t.push.start();
  await t.push.setAccount(signer.pubkey);
  expect((await t.push.enable({ categories: ["reply", "mention"] })).ok).toBe(true);
  await rested(t);
  signer.signed = [];
  return {
    ...t,
    signer,
    get agree() {
      return t.agree;
    },
    set agree(v) {
      t.agree = v;
    },
  };
};

const registered = (t: TestNip9aPush, relay: string): NostrEvent => {
  const [event, ...more] = t.relays.registrations(relay);
  expect(more).toEqual([]);
  return event as NostrEvent;
};

const addresses = (t: TestNip9aPush): string[] =>
  [...t.gateway.subs.values()].flatMap((s) => Object.values(s.settings.callbacks));

describe("off until the app asks", () => {
  it("without nip9a the entry is the manager: no request, no prompt, no new field", async () => {
    const relays = fakeRelays({ [A]: calls() });
    const gateway = createFakeGateway({ metadata: { accepts_nip9a: true } });
    const run = async (make: typeof createNostrPush | undefined) => {
      const t = createTestPush({ relays, gateway, options: { relays: [A] } });
      const push = make
        ? make({
            gateway: gateway.origin,
            signer: t.signer,
            store: t.store,
            verifier: verifyEvent,
            relays: [A],
            platform: {
              support: () => "supported",
              serviceWorker: t.serviceWorker,
              notification: t.notification,
              permissions: t.permissions,
              locks: t.locks,
              broadcastChannel: t.channels.open,
              document: t.document,
              window: t.window,
              location: t.location,
              fetch: gateway.fetch,
              webSocket: relays.open,
              now: t.clock.now,
            },
          })
        : t.push;
      const before = gateway.seen.length;
      await push.start();
      await push.setAccount(t.signer.pubkey);
      await push.enable({ categories: ["reply"] });
      await push.setCategories(["mention"]);
      await idle(push);
      return {
        keys: Object.keys(push.state).sort(),
        methods: Object.keys(push).sort(),
        seen: gateway.seen
          .slice(before)
          .map((s) => `${s.method} ${s.path.replace(/s\/.+/, "s/x")}`),
        prompts: t.signer.prompts,
        values: (await t.store.listValues("")).map((v) => v.key.replace(t.signer.pubkey, "x")),
      };
    };
    expect(await run(createNostrPush)).toEqual(await run(undefined));
    expect(relays.nip11Requests).toEqual([]);
    expect(relays.published).toEqual([]);
  });

  it("nip9a needs the app's hooks", () => {
    expect(() => createNostrPush({ verifier: verifyEvent, nip9a: true } as never)).toThrow(
      TypeError,
    );
  });

  it("asks no relay while the push server takes no calls", async () => {
    const t = await enabled({ [A]: calls() }, { gateway: createFakeGateway() });
    expect(t.push.state.nip9a).toMatchObject({ status: "notOffered", signatures: 0, relays: [] });
    expect(await t.push.connectRelays()).toMatchObject({ ok: false, detail: "notOffered" });
    expect(t.relays.nip11Requests).toEqual([]);
    expect(t.signer.signed).toEqual([]);
  });
});

describe("which relays", () => {
  it('without a "9a" in their documents nothing is signed, and the state says so calmly', async () => {
    const t = await enabled({
      [PLAIN]: { nip11: { supported_nips: [1, 9], nip9a: true } },
      "wss://silent.example.net/": {},
    });
    expect(t.push.state.nip9a).toMatchObject({ status: "noRelays", relays: [], signatures: 0 });
    expect(t.push.state.nip9a?.statement.en).toContain("Nothing is wrong");
    expect(await t.push.connectRelays()).toEqual({ ok: true, value: { done: [], missing: [] } });
    expect(t.asks).toEqual([]);
    expect(t.signer.signed).toEqual([]);
    expect(t.relays.published).toEqual([]);
    expect(t.gateway.bodies("PATCH")).toEqual([]);
  });

  it("not those the gateway reads itself, and no more than it takes", async () => {
    const attached = "wss://relay.example.com/";
    const gateway = createFakeGateway({
      metadata: { accepts_nip9a: true, limits: { max_nip9a_relays: 1 } },
    });
    const t = await enabled({ [attached]: calls(), [A]: calls(), [B]: calls() }, { gateway });
    expect(t.push.state.nip9a).toMatchObject({ status: "off", signatures: 3 });
    expect(await t.push.connectRelays()).toEqual({ ok: true, value: { done: [A], missing: [] } });
    expect(t.push.state.nip9a?.status).toBe("on");
    expect(t.relays.published.map((p) => p.relay)).toEqual([A]);
  });

  it("the account's NIP-65 read relays when the app names none", async () => {
    const signer = counting();
    const list = await signer.signEvent({
      kind: KIND.relayList,
      created_at: 1764719000,
      content: "",
      tags: [
        ["r", A, "read"],
        ["r", B, "write"],
      ],
    });
    const relays = fakeRelays({
      [A]: calls(),
      [B]: calls(),
      "wss://lookup.example.net/": { events: [list] },
    });
    const gateway = createFakeGateway({
      metadata: { accepts_nip9a: true, fallback_relays: ["wss://lookup.example.net/"] },
    });
    const t = createTestNip9aPush({ relays, gateway, signer });
    await t.push.start();
    await t.push.setAccount(signer.pubkey);
    await t.push.enable({ categories: ["reply"] });
    expect(await t.push.connectRelays()).toMatchObject({ ok: true, value: { done: [A] } });
    expect(relays.published.map((p) => p.relay)).toEqual([A]);
  });
});

describe("connecting", () => {
  it("one event for each relay, to that relay alone, after the user agreed to the number", async () => {
    const t = await enabled({ [A]: calls(), [B]: calls(), [PLAIN]: { nip11: {} } });
    expect(t.push.state.nip9a).toMatchObject({ status: "off", signatures: 4 });
    expect(t.signer.signed).toEqual([]);
    expect(await t.push.connectRelays()).toEqual({
      ok: true,
      value: { done: [A, B], missing: [] },
    });

    expect(t.asks).toEqual([{ signatures: 4, relays: [A, B], reason: "connect" }]);
    expect(t.signer.signed).toEqual([27235, 27235, 30390, 30390]);
    expect(t.push.state.nip9a).toMatchObject({
      status: "on",
      signatures: 0,
      relays: [
        { url: A, state: "on", covers: ["public"], pending: [], problem: null },
        { url: B, state: "on", covers: ["public"], pending: [], problem: null },
      ],
    });
    const [a, b] = [registered(t, A), registered(t, B)];
    expect(firstTag(a, "d")).not.toEqual(firstTag(b, "d"));
    expect(firstTag(a, "callback")).not.toEqual(firstTag(b, "callback"));
    expect(a.tags.map((x) => x[0])).toEqual([
      "d",
      "relay",
      "filter",
      "ignore_self",
      "include_event",
      "callback",
    ]);
    expect(firstTag(a, "relay")).toEqual(["relay", A]);
    expect(JSON.parse(firstTag(a, "filter")?.[1] ?? "")).toEqual({
      kinds: [1, 1111, 30023],
      "#p": [t.signer.pubkey],
    });
    const [sub] = [...t.gateway.subs.values()];
    expect(sub?.settings.relays.nip9a).toEqual([
      { url: A, d: firstTag(a, "d")?.[1], refetch: true },
      { url: B, d: firstTag(b, "d")?.[1], refetch: true },
    ]);
    // Tapping again asks for nothing.
    t.signer.signed = [];
    expect((await t.push.connectRelays()).ok).toBe(true);
    expect(t.signer.signed).toEqual([]);
    expect(t.asks).toHaveLength(1);
    expect(t.relays.published).toHaveLength(2);
  });

  it("without the user's yes nothing is asked of the signer or the gateway", async () => {
    const t = await enabled({ [A]: calls() });
    t.agree = false;
    expect(await t.push.connectRelays()).toMatchObject({ ok: false, reason: "cancelled" });
    expect(t.signer.signed).toEqual([]);
    expect(t.gateway.bodies("PATCH")).toEqual([]);
    expect(t.push.state.nip9a).toMatchObject({ status: "off", busy: false });
  });

  it("one relay refuses: the other works, the state names it, and it is tried without a new signature", async () => {
    const t = await enabled({
      [A]: calls(),
      [B]: calls({ onPublish: { ok: false, message: "blocked: members only" } }),
    });
    expect(await t.push.connectRelays()).toEqual({ ok: true, value: { done: [A], missing: [B] } });
    expect(t.push.state.nip9a).toMatchObject({
      status: "incomplete",
      signatures: 0,
      relays: [
        { url: A, state: "on" },
        { url: B, state: "missing", problem: "refused", message: "blocked: members only" },
      ],
    });
    t.signer.signed = [];
    t.relays.set(B, calls());
    expect(await t.push.connectRelays()).toMatchObject({ value: { done: [A, B], missing: [] } });
    expect(t.signer.signed).toEqual([]);
    expect(t.push.state.nip9a?.status).toBe("on");
  });

  it.each(["reject", "hang"] as const)(
    "a signer that stops in the middle (%s) leaves what was done",
    async (how) => {
      const t = await enabled(
        { [A]: calls(), [B]: calls(), "wss://c.example.net/": calls() },
        { options: { signTimeoutMs: 60 } },
      );
      t.signer.stopAfter = 3;
      t.signer.how = how;
      expect(await t.push.connectRelays()).toEqual({
        ok: true,
        value: { done: [A], missing: [B, "wss://c.example.net/"] },
      });
      expect(t.push.state.nip9a).toMatchObject({
        status: "incomplete",
        signatures: 2,
        relays: [
          { url: A, state: "on", problem: null },
          { url: B, state: "missing", problem: "signature" },
          { url: "wss://c.example.net/", state: "missing", problem: "signature" },
        ],
      });
      // The rest later: only what is missing is signed.
      delete t.signer.stopAfter;
      t.signer.signed = [];
      expect(await t.push.connectRelays()).toMatchObject({ value: { missing: [] } });
      expect(t.asks.at(-1)).toMatchObject({ signatures: 2 });
      expect(t.signer.signed).toEqual([30390, 30390]);
    },
  );

  it("a signer that never answers the gateway's request: an outcome, and nothing is published", async () => {
    const t = await enabled({ [A]: calls() }, { options: { signTimeoutMs: 40 } });
    t.signer.stopAfter = 0;
    t.signer.how = "hang";
    expect(await t.push.connectRelays()).toMatchObject({ ok: false, reason: "signerUnavailable" });
    expect(t.push.state.lastOutcome).toMatchObject({ op: "connectRelays" });
    expect(t.push.state.nip9a).toMatchObject({ status: "off", busy: false });
    expect(t.relays.published).toEqual([]);
  });

  it("never more signatures than announced: another client's change ends the attempt", async () => {
    const t = await enabled({ [A]: calls() });
    const held = t.gateway.hold({ method: "PATCH" });
    const connecting = t.push.connectRelays();
    await held.reached;
    for (const sub of t.gateway.subs.values()) {
      sub.settings.generation++;
    }
    held.release();
    expect(await connecting).toMatchObject({ ok: false, reason: "retryLater" });
    expect(t.signer.signed).toEqual([27235, 27235]);
  });

  it("nor when the gateway refuses the sign-in: the request is not signed once more", async () => {
    const t = await enabled({ [A]: calls() });
    t.gateway.failNext({ status: 401, code: "auth" }, { method: "PATCH" });
    expect(await t.push.connectRelays()).toMatchObject({ ok: false, detail: "auth" });
    expect(t.signer.signed).toEqual([27235, 27235]);
    expect(t.relays.published).toEqual([]);
  });

  it("another account becomes active in the middle: its signer is not asked, the first keeps its place", async () => {
    const t = await enabled({ [A]: calls() });
    const held = t.gateway.hold({ method: "PATCH" });
    const connecting = t.push.connectRelays();
    await held.reached;
    await t.push.setAccount(fakeSigner().pubkey);
    held.release();
    expect((await connecting).ok).toBe(false);
    expect(t.signer.signed).toEqual([27235, 27235]);
    expect(t.push.state.nip9a).toBeNull();
    await t.push.setAccount(t.signer.pubkey);
    await rested(t);
    // The address is there; only the registration is missing.
    expect(t.push.state.nip9a).toMatchObject({ status: "incomplete", signatures: 1 });
    expect(await t.push.connectRelays()).toMatchObject({ value: { done: [A] } });
    expect(t.push.state.nip9a?.status).toBe("on");
  });

  it("a relay that has given NIP-9A up since the look gets no event", async () => {
    const t = await enabled({ [A]: calls() });
    const held = t.gateway.hold({ method: "PATCH" });
    const connecting = t.push.connectRelays();
    await held.reached;
    t.relays.set(A, { nip11: { supported_nips: [1] } });
    held.release();
    expect(await connecting).toMatchObject({ value: { done: [], missing: [A] } });
    expect(t.relays.published).toEqual([]);
    expect(t.push.state.nip9a?.relays).toMatchObject([{ state: "missing", problem: "notOffered" }]);
  });

  it("read back as the user: a relay that says yes and keeps nothing is not counted", async () => {
    const relays = fakeRelays({ [A]: calls(), [B]: calls({ onPublish: { ok: true } }) });
    const t = await enabled(
      { [A]: calls(), [B]: calls() },
      { relays, hooks: { readBack: relays.readBack } },
    );
    expect(await t.push.connectRelays()).toEqual({ ok: true, value: { done: [A], missing: [B] } });
    expect(t.push.state.nip9a?.relays[1]).toMatchObject({ state: "missing", problem: "notHeld" });
  });
});

describe("changed categories", () => {
  it("a new revision at the same address, pending until the relay takes it", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    const before = registered(t, A);
    t.signer.signed = [];
    t.relays.set(A, calls({ onPublish: { ok: false, message: "error: try later" } }));
    expect((await t.push.setCategories(["reply", "mention", "reaction"])).ok).toBe(true);
    await rested(t);
    expect(t.asks.at(-1)).toEqual({ signatures: 1, relays: [A], reason: "categories" });
    // The relay still sends replies, but the group is only covered with all its kinds.
    expect(t.push.state.nip9a).toMatchObject({
      status: "incomplete",
      relays: [{ url: A, state: "on", covers: [], pending: ["public"], problem: "refused" }],
    });
    t.relays.set(A, calls());
    await t.push.connectRelays();
    const after = registered(t, A);
    expect(t.push.state.nip9a?.status).toBe("on");
    expect(firstTag(after, "d")).toEqual(firstTag(before, "d"));
    expect(firstTag(after, "callback")).toEqual(firstTag(before, "callback"));
    expect(after.created_at).toBeGreaterThan(before.created_at);
    expect(JSON.parse(firstTag(after, "filter")?.[1] ?? "").kinds).toEqual([1, 7, 1111, 30023]);
    // Setting them cost the gateway's two, the relay one, and trying again none.
    expect(t.signer.signed).toEqual([27235, 27235, 30390]);
  });

  it("changed while offline: the relays follow once the gateway has the change", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    const before = registered(t, A);
    t.gateway.down = true;
    expect((await t.push.setCategories(["reply", "repost"])).ok).toBe(false);
    await rested(t);
    // Nothing is asked for a change the gateway does not know.
    expect(t.asks).toHaveLength(1);
    expect(t.push.state.nip9a?.status).toBe("on");
    t.gateway.down = false;
    expect((await t.push.repair()).ok).toBe(true);
    await rested(t);
    expect(t.asks.at(-1)).toMatchObject({ signatures: 1, reason: "categories" });
    const after = registered(t, A);
    expect(after.created_at).toBeGreaterThan(before.created_at);
    expect(JSON.parse(firstTag(after, "filter")?.[1] ?? "").kinds).toEqual([1, 6, 16, 1111]);
    expect(t.push.state.nip9a?.status).toBe("on");
  });

  it("not agreed to: the edit counts, the relay's new group waits", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    t.signer.signed = [];
    t.agree = false;
    const consent = t.push.createDmConsent();
    expect(await t.push.setDm(consent)).toMatchObject({ ok: true, value: { dm: true } });
    await rested(t);
    expect(t.signer.signed).toEqual([27235, 27235]);
    expect(t.push.state.nip9a).toMatchObject({
      status: "incomplete",
      signatures: 1,
      relays: [{ covers: ["public"], pending: ["dm"] }],
    });
    t.agree = true;
    await t.push.connectRelays();
    expect(t.push.state.nip9a).toMatchObject({
      status: "on",
      relays: [{ covers: ["public", "dm"] }],
    });
    expect(tagValues(registered(t, A), "filter")).toHaveLength(2);
  });

  it("quotes count: a relay sends them only when its registration has their kinds", async () => {
    const gateway = createFakeGateway({ metadata: { accepts_nip9a: true } });
    gateway.meta.preferences = { ...gateway.meta.preferences, opt_in_categories: ["quote"] };
    let categories: OptInCategory[] = [];
    const options = { optIn: optInCategories(() => ({ categories })) };
    const t = await enabled({ [A]: calls() }, { gateway, options });
    const kinds = () => JSON.parse(firstTag(registered(t, A), "filter")?.[1] ?? "").kinds;
    await t.push.setCategories(["reaction"]);
    await t.push.connectRelays();
    expect(kinds()).toEqual([7]);

    t.agree = false;
    categories = ["quote"];
    expect((await t.push.setCategories(["reaction"])).ok).toBe(true);
    await rested(t);
    expect(t.asks.at(-1)).toEqual({ signatures: 1, relays: [A], reason: "categories" });
    const waiting = {
      status: "incomplete",
      signatures: 1,
      relays: [{ url: A, state: "on", covers: [], pending: ["public"] }],
    };
    expect(t.push.state.nip9a).toMatchObject(waiting);
    // A page opened later says the same.
    const { store, relays, signer } = t;
    const later = createTestNip9aPush({
      gateway,
      store,
      relays,
      signer,
      options: { ...options, relays: [A] },
    });
    await later.push.start();
    await later.push.setAccount(signer.pubkey);
    await rested(later);
    expect(later.push.state.nip9a).toMatchObject(waiting);
    later.push.dispose();

    t.agree = true;
    await t.push.connectRelays();
    expect(kinds()).toEqual([1, 7, 1111, 30023]);
    expect(t.push.state.nip9a).toMatchObject({ status: "on", relays: [{ covers: ["public"] }] });
  });

  it("quotes turned on elsewhere: once the settings are read, the relay is not covered", async () => {
    const gateway = createFakeGateway({ metadata: { accepts_nip9a: true } });
    gateway.meta.preferences = { ...gateway.meta.preferences, opt_in_categories: ["quote"] };
    const t = await enabled({ [A]: calls() }, { gateway });
    await t.push.setCategories(["reaction"]);
    await t.push.connectRelays();
    expect(t.push.state.nip9a?.status).toBe("on");
    for (const { settings } of gateway.subs.values()) {
      settings.preferences.categories.push("quote");
    }
    expect((await t.push.refresh()).ok).toBe(true);
    await rested(t);
    expect(t.push.state.nip9a).toMatchObject({ status: "incomplete", signatures: 1 });
  });

  it("without connected relays an edit asks nothing", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.setCategories(["reply"]);
    await rested(t);
    expect(t.asks).toEqual([]);
    expect(t.relays.published).toEqual([]);
  });
});

describe("in the background", () => {
  /** The page is opened again: another tab's manager on the same store. */
  const reopened = async (t: TestNip9aPush, over: Over = {}): Promise<TestNip9aPush> => {
    t.push.dispose();
    const next = createTestNip9aPush({
      gateway: t.gateway,
      signer: t.signer,
      store: t.store,
      pushManager: t.pushManager,
      notification: t.notification,
      locks: t.locks,
      channels: t.channels,
      clock: t.clock,
      relays: t.relays,
      options: { relays: [A, B] },
      ...over,
    });
    await next.push.start();
    await next.push.setAccount(t.signer.pubkey);
    await rested(next);
    return next;
  };

  it("weekly the same event again, unchanged and without the signer", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    t.signer.signed = [];
    t.clock.advance(3 * DAY_MS);
    let next = await reopened(t);
    expect(t.relays.published).toHaveLength(1);
    t.clock.advance(5 * DAY_MS);
    next = await reopened(next);
    expect(t.relays.published).toHaveLength(2);
    expect(t.relays.published[1]?.event).toEqual(t.relays.published[0]?.event);
    expect(t.relays.published[1]?.interactive).toBe(false);
    expect(t.signer.signed).toEqual([]);
    expect(next.asks).toEqual([]);
    expect(next.push.state.nip9a?.status).toBe("on");
  });

  it("two tabs send it once, and see the same", async () => {
    const t = await enabled({ [A]: calls() });
    const other = createTestNip9aPush({
      ...t,
      options: { relays: [A] },
    });
    await other.push.start();
    await other.push.setAccount(t.signer.pubkey);
    await rested(other);
    await t.push.connectRelays();
    await rested(other);
    expect(other.push.state.nip9a).toEqual(t.push.state.nip9a);
    t.clock.advance(8 * DAY_MS);
    t.document.dispatch("visibilitychange");
    await rested(t);
    await rested(other);
    expect(t.relays.published).toHaveLength(2);
  });

  it("an event that did not arrive goes out again without a signature", async () => {
    const t = await enabled({ [A]: calls() });
    t.relays.set(A, calls({ onPublish: { ok: false, message: "rate-limited: slow down" } }));
    expect(await t.push.connectRelays()).toMatchObject({ value: { missing: [A] } });
    expect(t.push.state.nip9a?.relays).toMatchObject([{ state: "missing", problem: "noAnswer" }]);
    t.relays.set(A, calls());
    t.signer.signed = [];
    t.clock.advance(2 * 3_600_000);
    const next = await reopened(t);
    expect(next.push.state.nip9a?.status).toBe("on");
    expect(t.signer.signed).toEqual([]);
  });

  it("the gateway gave out new addresses: the state says so, and a tap makes a fresh start", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    const before = registered(t, A);
    t.gateway.renewCallbacks();
    t.clock.advance(2 * 3_600_000);
    const next = await reopened(t);
    expect(next.push.state.nip9a).toMatchObject({
      status: "incomplete",
      signatures: 3,
      relays: [{ url: A, state: "missing", covers: [], problem: "address" }],
    });
    expect((await next.push.connectRelays()).ok).toBe(true);
    const fresh = t.relays.published.at(-1)?.event as NostrEvent;
    expect(firstTag(fresh, "d")).not.toEqual(firstTag(before, "d"));
    expect(firstTag(fresh, "callback")?.[1]).toBe(addresses(t)[0]);
    expect(next.push.state.nip9a?.status).toBe("on");
  });

  it("a server that takes no calls for a while: the page left open loses no address", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    const before = t.push.state.nip9a;
    t.gateway.meta.accepts_nip9a = false;
    t.clock.advance(2 * 3_600_000);
    t.document.dispatch("visibilitychange");
    await rested(t);
    expect(t.push.state.nip9a).toMatchObject({ status: "notOffered", signatures: 0 });
    t.gateway.meta.accepts_nip9a = true;
    t.clock.advance(2 * 3_600_000);
    const next = await reopened(t, { options: { relays: [A] } });
    expect(next.push.state.nip9a).toEqual(before);
    expect(next.push.state.nip9a).toMatchObject({ status: "on", signatures: 0 });
  });

  it("a relay whose last call was wrong covers nothing until it is right again", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    t.gateway.degradeCallback(A, "the event was not for this user");
    t.clock.advance(2 * 3_600_000);
    const next = await reopened(t);
    expect(next.push.state.nip9a).toMatchObject({
      status: "incomplete",
      relays: [{ state: "degraded", covers: [], message: "the event was not for this user" }],
    });
  });
});

describe("the end", () => {
  const note = async (to: string): Promise<NostrEvent> =>
    fakeSigner().signEvent({ kind: 1, created_at: 1764720000, content: "hi", tags: [["p", to]] });

  it("a call reaches the gateway, and after disconnectRelays() gets 404: the relay forgets it", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    const event = await note(t.signer.pubkey);
    expect(await t.relays.call(A, event)).toEqual([200]);
    expect(t.gateway.called).toMatchObject([{ relay: A, status: 200, body: { id: event.id } }]);
    expect(await t.push.disconnectRelays()).toEqual({ ok: true, value: undefined });
    expect(t.relays.published).toHaveLength(1);
    expect(t.push.state.nip9a).toMatchObject({ status: "off", relays: [{ state: "missing" }] });
    expect(await t.relays.call(A, event)).toEqual([404]);
    expect(t.relays.registrations(A)).toEqual([]);
  });

  it("disable() ends it too, publishes nothing, and turning push on again starts at zero", async () => {
    const t = await enabled({ [A]: calls() });
    await t.push.connectRelays();
    expect((await t.push.disable()).ok).toBe(true);
    expect(t.push.state.nip9a).toBeNull();
    expect(await t.relays.call(A, await note(t.signer.pubkey))).toEqual([404]);
    expect(t.relays.published).toHaveLength(1);
    await t.push.enable();
    await rested(t);
    expect(t.push.state.nip9a?.status).toBe("off");
    expect(t.asks).toHaveLength(1);
  });

  it("turned off while the signer is asked: what is signed afterwards is not sent", async () => {
    const t = await enabled({ [A]: calls(), [B]: calls() });
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const inner = t.signer.signEvent;
    t.signer.signEvent = async (e) => {
      if (e.kind === 30390) {
        await gate;
      }
      return inner(e);
    };
    const connecting = t.push.connectRelays();
    while (t.gateway.bodies("PATCH").length === 0) {
      await new Promise((r) => setTimeout(r, 1));
    }
    await new Promise((r) => setTimeout(r, 10));
    expect((await t.push.disable()).ok).toBe(true);
    release();
    await connecting;
    expect(t.relays.published).toEqual([]);
    expect(t.signer.signed.filter((k) => k === 30390)).toHaveLength(1);
    expect((await t.store.listValues("nip9a\n")).every((v) => !("on" in (v.value as object)))).toBe(
      true,
    );
  });
});

describe("the secret address", () => {
  it("is in no state, outcome, log, tap or message between tabs, also when a relay repeats it", async () => {
    const lines: string[] = [];
    const clicks: unknown[] = [];
    const states: unknown[] = [];
    const outcomes: unknown[] = [];
    const relays = fakeRelays({ [A]: calls(), [B]: calls() });
    const loud = {
      publish: async (relay: string, event: NostrEvent) => {
        const callback = firstTag(event, "callback")?.[1] ?? "";
        if (relay === A) {
          throw new Error(`could not send ${JSON.stringify(event)}`);
        }
        return { ok: false, message: `error: GET ${callback.toUpperCase()} timed out` };
      },
    };
    const t = await enabled(
      { [A]: calls(), [B]: calls() },
      { relays, hooks: loud, options: { log: (op, summary) => lines.push(`${op} ${summary}`) } },
    );
    t.push.subscribe((s) => states.push(s));
    t.push.onNotificationClick((c) => void clicks.push(c));
    outcomes.push(await t.push.connectRelays());
    expect(t.push.state.nip9a?.relays).toMatchObject([
      { problem: "noAnswer", message: null },
      { problem: "refused", message: null },
    ]);
    t.serviceWorker.postClick({ type: "test", to: t.signer.pubkey });
    // A gateway that is gone in the middle of a change, too.
    t.gateway.failNext({ status: 500, body: { message: addresses(t)[0] } }, { method: "PATCH" });
    outcomes.push(await t.push.disconnectRelays());
    await rested(t);

    const secrets = addresses(t).map((url) => url.split("/").at(-1) as string);
    expect(secrets).toHaveLength(2);
    const seen = JSON.stringify([states, lines, clicks, outcomes, t.channels.posted]).toLowerCase();
    expect(clicks).toHaveLength(1);
    expect(seen).toContain("nip9a");
    for (const secret of secrets) {
      for (let i = 0; i + 8 <= secret.length; i++) {
        expect(seen.includes(secret.slice(i, i + 8).toLowerCase())).toBe(false);
      }
    }
  });
});

it("the statements to show before connecting have stable ids", () => {
  expect(NIP9A_STATEMENTS.map((s) => s.id)).toEqual(["signatures", "relayLearns", "serverAsks"]);
});
