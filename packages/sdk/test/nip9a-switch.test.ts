/** Step 5 of a gateway switch: the relays that called the old gateway call the new one. */
import { type Category, firstTag, KIND } from "@nostr-push/protocol";
import {
  createFakeGateway,
  createTestNip9aPush,
  type FakeGateway,
  type FakeRelayBehaviour,
  fakeRelays,
  fakeSigner,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { switchGateway } from "../src/index.ts";
import { type Nip9aSwitchOptions, nip9aSwitch, type SignatureAsk } from "../src/nip9a/index.ts";
import { verifyEvent } from "../src/verify.ts";

const A = "wss://a.example.net/";
const B = "wss://b.example.net/";
const calls = (more: FakeRelayBehaviour = {}): FakeRelayBehaviour => ({
  nip11: { supported_nips: ["9a"] },
  ...more,
});

/** Connected at the old gateway with both relays; the page then moves to the new one. */
const setup = async (newGateway?: FakeGateway) => {
  const old = createFakeGateway({
    origin: "https://old.example.com",
    metadata: { accepts_nip9a: true },
  });
  const next =
    newGateway ??
    createFakeGateway({ origin: "https://new.example.com", metadata: { accepts_nip9a: true } });
  const relays = fakeRelays({ [A]: calls(), [B]: calls() });
  const signer = fakeSigner();
  const t = createTestNip9aPush({ gateway: old, relays, signer, options: { relays: [A, B] } });
  await t.push.start();
  await t.push.setAccount(signer.pubkey);
  await t.push.enable({ categories: ["reply"] });
  expect(await t.push.connectRelays()).toMatchObject({ value: { done: [A, B] } });
  t.push.dispose();
  next.elsewhere = old.fetch;
  relays.reach = next.fetch;
  const asks: SignatureAsk[] = [];
  let kinds: number[] = [];
  const counted = {
    getPublicKey: () => signer.getPublicKey(),
    signEvent: (e: Parameters<typeof signer.signEvent>[0]) => {
      kinds.push(e.kind);
      return signer.signEvent(e);
    },
  };
  const move = (opts: {
    agree?: boolean;
    hooks?: Partial<Nip9aSwitchOptions>;
    without?: true;
    categories?: Category[];
  }) => {
    kinds = [];
    return switchGateway({
      gateway: next.origin,
      accounts: [{ signer: counted, preferences: { categories: opts.categories ?? ["reply"] } }],
      store: t.store,
      fetch: next.fetch,
      confirm: async () => true,
      obtainEndpoint: async () => {
        // The user has decided by now: nothing is asked once the old endpoint is gone.
        expect(asks).toHaveLength(opts.without || !next.meta.accepts_nip9a ? 0 : 1);
        return {
          subscription: {
            endpoint: "https://web.push.apple.com/send/new",
            keys: { p256dh: "BAAA", auth: "AAAA" },
          },
        };
      },
      ...(opts.without
        ? {}
        : {
            nip9a: nip9aSwitch({
              verifier: verifyEvent,
              publish: relays.publish,
              confirmSignatures: (ask) => {
                asks.push(ask);
                return opts.agree ?? true;
              },
              ...opts.hooks,
            }),
          }),
    });
  };
  return { t, old, next, relays, signer, asks, move, signed: () => kinds };
};

describe("switchGateway with relays that call", () => {
  it("a fresh address and d for each relay; the old ones end with the old subscription", async () => {
    const { t, old, next, relays, signer, asks, move, signed } = await setup();
    const before = new Set(relays.registrations(A).map((e) => firstTag(e, "d")?.[1]));
    const result = await move({});
    expect(asks).toEqual([{ signatures: 2, relays: [A, B], reason: "switch" }]);
    expect(result.nip9a).toEqual([{ pubkey: signer.pubkey, done: [A, B], missing: [] }]);
    expect(signed().filter((k) => k === KIND.nip9aSubscription)).toHaveLength(2);
    expect(old.subs.size).toBe(0);
    const fresh = relays.registrations(A).find((e) => !before.has(firstTag(e, "d")?.[1]));
    expect(firstTag(fresh ?? { tags: [] }, "callback")?.[1]).toContain(next.origin);

    // The managed entry goes on with what the switch registered.
    const again = createTestNip9aPush({
      gateway: next,
      relays,
      signer,
      store: t.store,
      options: { relays: [A, B] },
    });
    await again.push.start();
    await again.push.setAccount(signer.pubkey);
    expect((await again.push.enable({ categories: ["reply"] })).ok).toBe(true);
    await again.push.connectRelays();
    expect(again.push.state.nip9a?.status).toBe("on");
    expect(again.asks).toEqual([]);
  });

  it("the relays are asked for quotes too, where the user has them on", async () => {
    const { next, relays, move } = await setup();
    next.meta.preferences = { ...next.meta.preferences, opt_in_categories: ["quote"] };
    expect((await move({ categories: ["reaction", "quote"] })).nip9a?.[0]?.missing).toEqual([]);
    const { kinds } = JSON.parse(
      firstTag(relays.registrations(A).at(-1) ?? { tags: [] }, "filter")?.[1] ?? "{}",
    );
    expect(kinds).toEqual([1, 7, 1111, 30023]);
  });

  it("the account moves without its relays when the user declines, and is told which", async () => {
    const { next, relays, move, signed } = await setup();
    const sent = relays.published.length;
    const result = await move({ agree: false });
    expect(result).toMatchObject({ status: "switched", nip9a: [{ done: [], missing: [A, B] }] });
    expect(signed()).not.toContain(KIND.nip9aSubscription);
    expect(relays.published).toHaveLength(sent);
    expect([...next.subs.values()][0]?.settings.relays.nip9a).toEqual([]);
  });

  it("a new gateway that takes no calls: nothing is asked or signed", async () => {
    const { asks, move, signed } = await setup(
      createFakeGateway({ origin: "https://new.example.com" }),
    );
    expect(await move({})).toMatchObject({ status: "switched", nip9a: [{ missing: [A, B] }] });
    expect(asks).toEqual([]);
    expect(signed()).not.toContain(KIND.nip9aSubscription);
  });

  it("a signer that never answers for a relay does not hold the switch", async () => {
    const { move, relays, old, signer } = await setup();
    const sent = relays.published.length;
    const sign = signer.signEvent;
    signer.signEvent = (e) => (e.kind === KIND.nip9aSubscription ? new Promise(() => {}) : sign(e));
    const result = await move({ hooks: { signTimeoutMs: 30 } });
    expect(result).toMatchObject({ status: "switched", nip9a: [{ done: [], missing: [A, B] }] });
    expect(result.created).toHaveLength(1);
    expect(old.subs.size).toBe(0);
    expect(relays.published).toHaveLength(sent);
  });

  it("without the option it does what it did", async () => {
    const { move, relays, signed } = await setup();
    const sent = relays.published.length;
    const result = await move({ without: true });
    expect("nip9a" in result).toBe(false);
    expect(signed()).not.toContain(KIND.nip9aSubscription);
    expect(relays.published).toHaveLength(sent);
  });
});
