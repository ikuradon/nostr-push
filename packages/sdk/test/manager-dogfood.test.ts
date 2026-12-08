/** Fixes found by moving an app onto the managed API (P2.5 B1, B2, F1-F13). */
import { CATEGORIES, type Category } from "@nostr-push/protocol";
import {
  createTestPush,
  FakeGateway,
  FakePushManager,
  fakeSigner,
  idle,
  type TestPush,
} from "@nostr-push/sdk/testing";
import { MemoryRecordStore } from "@nostr-push/sw/store";
import { describe, expect, it, vi } from "vitest";
import { NostrPushClient, subscribeWithKey } from "../src/index.ts";
import type { NostrPushOptions, SignerPresence } from "../src/manager/index.ts";
import { type ManagerState, STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;

type Over = Parameters<typeof createTestPush>[0];

const ready = async (over: Over = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  return t;
};

const on = async (over: Over = {}): Promise<TestPush> => {
  const t = await ready(over);
  expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
  return t;
};

/** A second tab of `t`'s browser (same store, gateway, push manager, locks, channels). */
const tabOf = (t: TestPush, options: NostrPushOptions = {}): TestPush =>
  createTestPush({
    gateway: t.gateway,
    store: t.store,
    pushManager: t.pushManager,
    notification: t.notification,
    locks: t.locks,
    channels: t.channels,
    signer: t.signer,
    options,
  });

/**
 * A signer library still starting (nostr-login before `init`): no signer and `unknown` until
 * `whenReady` resolves after `ms`, then a silent signer.
 */
const lateSigner = (t: TestPush, ms: number): Pick<NostrPushOptions, "presence" | "signer"> => {
  let up = false;
  const presence: SignerPresence = {
    state: () => (up ? "silent" : "unknown"),
    whenReady: () =>
      new Promise<void>((r) =>
        setTimeout(() => {
          up = true;
          r();
        }, ms),
      ),
  };
  return { presence, signer: () => (up ? t.signer : undefined) };
};

describe("B1: signing operations wait for the signer's start-up", () => {
  it.each([
    ["setCategories", (t: TestPush) => t.push.setCategories(["mention"])],
    ["setDm", (t: TestPush) => t.push.setDm(false)],
    ["refresh", (t: TestPush) => t.push.refresh()],
    ["repair", (t: TestPush) => t.push.repair()],
    ["withClient", (t: TestPush) => t.push.withClient(async (_c, ctx) => ctx.account)],
  ] as const)("%s right after load succeeds once the presence settled", async (_name, op) => {
    const first = await on();
    const tab = tabOf(first, lateSigner(first, 30));
    await tab.push.setAccount(first.signer.pubkey);
    expect(tab.push.state.signer).not.toBe("silent");
    const out = await op(tab);
    expect(out).toMatchObject({ ok: true });
    expect(tab.push.state.signer).toBe("silent");
  });

  it("enable keeps its gesture rule: signerNotReady while the presence settles", async () => {
    const first = createTestPush();
    const late = createTestPush({ gateway: first.gateway, options: lateSigner(first, 30) });
    await late.push.setAccount(first.signer.pubkey);
    expect(await late.push.enable()).toMatchObject({
      ok: false,
      reason: "needsUserGesture",
      detail: "signerNotReady",
    });
    // setGateway waits for the presence: enable then goes through.
    expect((await late.push.setGateway(first.gateway.origin)).ok).toBe(true);
    expect((await late.push.enable()).ok).toBe(true);
  });
});

/** A second gateway with its own origin and VAPID key; `fetch` reaches both. */
const twoGateways = (t: TestPush) => {
  const other = new FakeGateway("https://other.example.com");
  const k = new Uint8Array(65).fill(7);
  k[0] = 4;
  other.meta.vapid_public_key = Buffer.from(k).toString("base64url");
  const fetch: typeof globalThis.fetch = (input, init) =>
    String(input).startsWith(other.origin)
      ? other.fetch(input, init)
      : t.gateway.fetch(input, init);
  return { other, fetch };
};

const stored = async (t: TestPush, account: string) =>
  ((await t.store.getValue(STATE_KEY)) as ManagerState).accounts[account];

describe("B2: DM consent is bound to its gateway", () => {
  it("consent while off for X, then Y loaded: desired.dm cleared, consent dropped, no dm sent", async () => {
    const base = createTestPush();
    const { other, fetch } = twoGateways(base);
    const t = await ready({ gateway: base.gateway, options: { platform: { fetch } } });
    const me = t.signer.pubkey;
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    expect(await t.push.setDm(t.push.createDmConsent())).toEqual({ ok: true, value: null });
    expect(t.push.state.desired?.dm).toBe(true);
    expect((await stored(t, me))?.dmConsent).toEqual({ gateway: t.gateway.origin });
    // The same gateway again keeps it.
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    await idle(t.push);
    expect(t.push.state.desired?.dm).toBe(true);

    expect((await t.push.setGateway(other.origin)).ok).toBe(true);
    await idle(t.push);
    expect(t.push.state.gateway?.origin).toBe(other.origin);
    expect(t.push.state.desired?.dm).toBe(false);
    expect((await stored(t, me))?.dmConsent).toBeUndefined();
    expect((await t.push.enable()).ok).toBe(true);
    const body = other.bodies("POST", CREATE).at(-1) as { preferences: { categories: string[] } };
    expect(body.preferences.categories).not.toContain("dm");
    expect(t.push.state.desired?.dm).toBe(false);
  });

  it("a consent stored for another gateway is dropped when start() loads the configured one", async () => {
    const t = await ready();
    const me = t.signer.pubkey;
    await t.store.updateValue?.(STATE_KEY, (s: ManagerState | undefined) => ({
      ...(s as ManagerState),
      accounts: {
        [me]: {
          enabled: false,
          epoch: 0,
          updatedAt: 0,
          desired: { dm: true },
          dmConsent: { gateway: "https://other.example.com" },
        },
      },
    }));
    const tab = tabOf(t);
    await tab.push.setAccount(me);
    await tab.push.start();
    await idle(tab.push);
    expect(tab.push.state.desired?.dm).toBe(false);
    expect((await stored(tab, me))?.dmConsent).toBeUndefined();
  });
});

describe("F13: setGateway selects only when the whole call succeeds", () => {
  it("a failed verifyAccount leaves the loaded gateway as it was", async () => {
    const base = createTestPush();
    const { other, fetch } = twoGateways(base);
    const t = await ready({ gateway: base.gateway, options: { platform: { fetch } } });
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    // The signer is not the active account: the check fails.
    await t.push.setAccount("ab".repeat(32));
    expect(
      await t.push.setGateway(`${other.origin}/some/path`, { verifyAccount: true }),
    ).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(t.push.state.gateway?.origin).toBe(t.gateway.origin);
    await t.push.setAccount(t.signer.pubkey);
    expect(
      await t.push.setGateway(`${other.origin}/some/path`, { verifyAccount: true }),
    ).toMatchObject({ ok: true, value: { origin: other.origin } });
    expect(t.push.state.gateway?.origin).toBe(other.origin);
  });

  it("nothing loaded before: a failure leaves state.gateway null", async () => {
    const t = createTestPush({ configuredGateway: null });
    await t.push.setAccount("ab".repeat(32));
    expect((await t.push.setGateway(t.gateway.origin, { verifyAccount: true })).ok).toBe(false);
    expect(t.push.state.gateway).toBeNull();
  });
});

describe('F1: state.signer is "pending" until the presence settled', () => {
  it("pending, then the presence's state once whenReady resolved", async () => {
    const base = createTestPush();
    const t = createTestPush({ gateway: base.gateway, options: lateSigner(base, 30) });
    expect(t.push.state.signer).toBe("pending");
    await t.push.setAccount(base.signer.pubkey);
    expect(t.push.state.signer).toBe("pending");
    await t.push.start();
    expect(t.push.state.signer).toBe("pending");
    await new Promise((r) => setTimeout(r, 60));
    expect(t.push.state.signer).toBe("silent");
  });

  it("without whenReady: never pending", () => {
    const t = createTestPush({ options: { presence: { state: () => "interactive" } } });
    expect(t.push.state.signer).toBe("unknown");
  });

  it("a whenReady that never resolves: settled once its 10 s bound passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = createTestPush({
        options: {
          presence: { state: () => "interactive", whenReady: () => new Promise(() => {}) },
        },
      });
      await t.push.setAccount(t.signer.pubkey);
      void t.push.refresh();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(t.push.state.signer).toBe("pending");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(t.push.state.signer).toBe("interactive");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("F11: loading and failing to load the gateway are visible", () => {
  it('busy is "loadGateway" while start() fetches the metadata', async () => {
    const base = createTestPush();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).includes("/.well-known/")) {
        await gate;
      }
      return base.gateway.fetch(input, init);
    };
    const t = createTestPush({ gateway: base.gateway, options: { platform: { fetch } } });
    const seen: (string | null)[] = [];
    t.push.subscribe((s) => seen.push(s.busy));
    const started = t.push.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.push.state).toMatchObject({ busy: "loadGateway", gateway: null });
    release();
    await started;
    await idle(t.push);
    expect(seen).toContain("loadGateway");
    expect(t.push.state.gateway?.origin).toBe(base.gateway.origin);
    expect(t.push.state.lastOutcome).toBeNull();
  });

  it("a failed load at start() is in lastOutcome; setGateway(same origin) reloads it while on", async () => {
    const first = await on();
    let down = true;
    let loads = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).includes("/.well-known/")) {
        loads++;
        if (down) {
          return new Response("{}", { status: 503 });
        }
      }
      return first.gateway.fetch(input, init);
    };
    const tab = tabOf(first, { platform: { fetch } });
    await tab.push.setAccount(first.signer.pubkey);
    await tab.push.start();
    await idle(tab.push);
    expect(tab.push.state).toMatchObject({
      status: "on",
      gateway: null,
      lastOutcome: { ok: false, reason: "retryLater", gateway: { status: 503 } },
    });
    down = false;
    const before = loads;
    expect(await tab.push.setGateway(first.gateway.origin)).toMatchObject({ ok: true });
    expect(loads).toBe(before + 1);
    expect(tab.push.state).toMatchObject({
      status: "on",
      gateway: { origin: first.gateway.origin },
      lastOutcome: null,
    });
  });

  it("while registrations exist, another origin is still refused (gatewayInUse)", async () => {
    const t = await on();
    const { other, fetch } = twoGateways(t);
    const tab = tabOf(t, { platform: { fetch } });
    await tab.push.setAccount(t.signer.pubkey);
    await tab.push.start();
    await idle(tab.push);
    expect(await tab.push.setGateway(other.origin)).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "gatewayInUse",
    });
    expect(tab.push.state.gateway?.origin).toBe(t.gateway.origin);
  });
});

describe("F12: a bootstrapped record with DM shows the missing consent", () => {
  /** An app's own L1 code registered `categories` earlier (no manager state yet). */
  const pilot = async (categories: Category[]) => {
    const gateway = new FakeGateway();
    const signer = fakeSigner();
    const store = new MemoryRecordStore();
    const pushManager = new FakePushManager();
    const client = new NostrPushClient({
      gateway: gateway.origin,
      store,
      signer,
      fetch: gateway.fetch,
    });
    const meta = await client.metadata(true);
    const { subscription } = await subscribeWithKey(pushManager, meta.vapid_public_key);
    const { settings } = await client.create({ subscription, preferences: { categories } });
    const t = await ready({ gateway, signer, store, pushManager });
    await idle(t.push);
    return { t, id: settings.id };
  };
  const held = (t: TestPush, id: string) => t.gateway.subs.get(id)?.settings.preferences.categories;

  it("consent again keeps DM: nothing is turned off", async () => {
    const { t, id } = await pilot(["reply", "dm"]);
    expect(t.push.state).toMatchObject({
      status: "on",
      desired: { categories: ["reply"], dm: false },
      applied: { id, dm: true },
      attention: "pending",
    });
    expect(await t.push.setDm(t.push.createDmConsent())).toMatchObject({
      ok: true,
      value: { dm: true },
    });
    expect(held(t, id)).toEqual(["reply", "dm"]);
    expect(t.push.state).toMatchObject({ desired: { dm: true }, attention: null });
  });

  it("the next edit turns DM off (it was shown as pending)", async () => {
    const { t, id } = await pilot(["reply", "dm"]);
    expect(await t.push.setCategories(["reply", "mention"])).toMatchObject({ ok: true });
    expect(held(t, id)).toEqual(["reply", "mention"]);
    expect(t.push.state).toMatchObject({
      desired: { categories: ["reply", "mention"], dm: false },
      applied: { dm: false },
      attention: null,
    });
  });

  it("repair's re-create sends no DM and ends with nothing pending", async () => {
    const { t } = await pilot(["reply", "dm"]);
    t.gateway.subs.clear();
    expect(await t.push.repair()).toEqual({ ok: true, value: undefined });
    const body = t.gateway.bodies("POST", CREATE).at(-1) as {
      preferences: { categories: string[] };
    };
    expect(body.preferences.categories).toEqual(["reply"]);
    expect(t.push.state).toMatchObject({
      desired: { dm: false },
      applied: { dm: false },
      attention: null,
    });
  });

  it("without DM on the record nothing is pending", async () => {
    const { t } = await pilot(["reply"]);
    expect(t.push.state).toMatchObject({
      desired: { categories: ["reply"], dm: false },
      applied: null,
      attention: null,
    });
  });

  it("enable() while on reads the record's settings (review r1 n3)", async () => {
    const { t, id } = await pilot(["reply", "dm"]);
    expect((await stored(t, t.signer.pubkey))?.applied?.relays).toBeUndefined();
    const reads = () => t.gateway.seen.filter((r) => r.method === "GET" && r.path.endsWith(id));
    expect(reads()).toHaveLength(0);
    expect(await t.push.enable()).toMatchObject({ ok: true, value: { id, dm: true } });
    expect(reads()).toHaveLength(1);
    expect((await stored(t, t.signer.pubkey))?.applied?.relays).toBeDefined();
  });
});

describe("F6: the public categories are exported", () => {
  it("from /manager and /manager/core: every category but dm, frozen", async () => {
    const full = await import("../src/manager/index.ts");
    const core = await import("../src/manager/core-index.ts");
    const expected = CATEGORIES.filter((c) => c !== "dm");
    for (const m of [full, core]) {
      expect(m.PUBLIC_CATEGORIES).toEqual(expected);
      expect(Object.isFrozen(m.PUBLIC_CATEGORIES)).toBe(true);
      expect(m.isPublicCategory("reply")).toBe(true);
      expect(m.isPublicCategory("dm")).toBe(false);
      expect(m.isPublicCategory("nope")).toBe(false);
      expect(m.isPublicCategory(1)).toBe(false);
    }
  });
});

describe("review r1 M1: a signing operation stays with the account it was called for", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** A and B both on (one device), each with its own signer. */
  const twoAccounts = async () => {
    const a = fakeSigner();
    const b = fakeSigner();
    const signer = (acc: string) => (acc === a.pubkey ? a : b);
    const first = createTestPush({ signer: a, options: { signer } });
    await first.push.start();
    for (const s of [b, a]) {
      await first.push.setAccount(s.pubkey);
      expect((await first.push.enable({ categories: ["reply"] })).ok).toBe(true);
    }
    await idle(first.push);
    return { first, a, b, signer };
  };
  const saved = async (t: TestPush, acc: string) =>
    ((await t.store.getValue(STATE_KEY)) as ManagerState).accounts[acc];

  it.each([
    ["setCategories", (t: TestPush) => t.push.setCategories(["mention"])],
    ["setDm", (t: TestPush) => t.push.setDm(false)],
    ["refresh", (t: TestPush) => t.push.refresh()],
    ["repair", (t: TestPush) => t.push.repair()],
    ["withClient", (t: TestPush) => t.push.withClient(async (_c, ctx) => ctx.account)],
  ] as const)(
    "%s: an account switch during the start-up wait → accountMismatch, nothing sent",
    async (_n, op) => {
      const { first, a, b, signer } = await twoAccounts();
      const presence: SignerPresence = {
        state: () => "silent",
        whenReady: () => sleep(50).then(() => {}),
      };
      const tab = tabOf(first, { signer, presence });
      await tab.push.setAccount(a.pubkey);
      const before = { a: await saved(first, a.pubkey), b: await saved(first, b.pubkey) };
      const requests = first.gateway.seen.length;
      const pending = op(tab);
      await sleep(5);
      await tab.push.setAccount(b.pubkey);
      expect(await pending).toMatchObject({ ok: false, reason: "accountMismatch" });
      expect(first.gateway.seen.length).toBe(requests);
      expect(await saved(first, a.pubkey)).toEqual(before.a);
      expect(await saved(first, b.pubkey)).toEqual(before.b);
    },
  );

  it("dispose() during the wait: refused, nothing sent", async () => {
    const { first, a, signer } = await twoAccounts();
    const tab = tabOf(first, {
      signer,
      presence: { state: () => "silent", whenReady: () => sleep(50).then(() => {}) },
    });
    await tab.push.setAccount(a.pubkey);
    const requests = first.gateway.seen.length;
    const pending = tab.push.setCategories(["mention"]);
    tab.push.dispose();
    expect((await pending).ok).toBe(false);
    expect(first.gateway.seen.length).toBe(requests);
  });

  it("no wait (presence settled): a switch in the same tick leaves the edit with A, as before", async () => {
    const { first, a, b } = await twoAccounts();
    await first.push.setAccount(a.pubkey);
    await idle(first.push);
    const pending = first.push.setCategories(["mention"]);
    void first.push.setAccount(b.pubkey);
    expect((await pending).ok).toBe(false);
    await idle(first.push);
    expect((await saved(first, a.pubkey))?.desired?.categories).toEqual(["mention"]);
    expect((await saved(first, b.pubkey))?.desired?.categories).toEqual(["reply"]);
  });
});

describe("a signing operation stays with the account's epoch it was called with (P3.5 r2 E3)", () => {
  it("another tab disables and re-enables during the wait: the older edit is not sent", async () => {
    const first = await on();
    const me = first.signer.pubkey;
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const tab = tabOf(first, { presence: { state: () => "silent", whenReady: () => gate } });
    await tab.push.setAccount(me);
    // start() reads the state and follows the other tab over the channel; it does not wait
    // for the presence, the edit does.
    await tab.push.start();
    const edit = tab.push.setCategories(["mention"]);
    expect((await first.push.disable()).ok).toBe(true);
    expect((await first.push.enable({ categories: ["repost"] })).ok).toBe(true);
    await idle(first.push);
    // The waiting tab has seen the newer choice (so its edit would start from it). It stays
    // busy with the edit, so no idle() here.
    await vi.waitFor(() => expect(tab.push.state.desired?.categories).toEqual(["repost"]));
    const requests = first.gateway.seen.length;
    open();
    expect(await edit).toMatchObject({ ok: false, reason: "cancelled" });
    await idle(tab.push);
    expect(first.gateway.seen.length).toBe(requests);
    const stored = ((await first.store.getValue(STATE_KEY)) as ManagerState).accounts[me];
    expect(stored?.desired?.categories).toEqual(["repost"]);
    expect([...first.gateway.subs.values()].map((s) => s.settings.preferences.categories)).toEqual([
      ["repost"],
    ]);
  });
});

describe("review r1 m2: setGateway re-checks the device's gateway before it selects", () => {
  it("another tab enabled at the device's gateway meanwhile: gatewayInUse, DM untouched", async () => {
    const base = createTestPush();
    const { other, fetch } = twoGateways(base);
    // Nothing loaded, and a signer library still starting: setGateway passes its first
    // gatewayInUse check, then waits until the test opens the gate (no timers). Only
    // setGateway asks this tab's presence, so `asked` means it is past that check.
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    let ask = () => {};
    const asked = new Promise<void>((r) => {
      ask = r;
    });
    const slow = createTestPush({
      gateway: base.gateway,
      configuredGateway: null,
      options: {
        platform: { fetch },
        presence: {
          state: () => "silent",
          whenReady: () => {
            ask();
            return gate;
          },
        },
      },
    });
    const tab = tabOf(slow, { platform: { fetch } });
    const me = slow.signer.pubkey;
    await slow.push.setAccount(me);
    const pending = slow.push.setGateway(other.origin);
    await asked;
    await tab.push.start();
    await tab.push.setAccount(me);
    expect(
      (await tab.push.enable({ categories: ["reply"], dm: tab.push.createDmConsent() })).ok,
    ).toBe(true);
    await idle(tab.push);
    const before = await stored(tab, me);
    expect(before?.dmConsent).toBeDefined();
    expect(before?.desired?.dm).toBe(true);

    open();
    expect(await pending).toMatchObject({ ok: false, reason: "refused", detail: "gatewayInUse" });
    await idle(slow.push);
    await idle(tab.push);
    expect(slow.push.state.gateway?.origin).not.toBe(other.origin);
    expect(await stored(tab, me)).toEqual(before);
    // Only its metadata was read.
    expect(other.seen.filter((s) => s.path !== "/.well-known/nostr-push.json")).toEqual([]);
  });
});
