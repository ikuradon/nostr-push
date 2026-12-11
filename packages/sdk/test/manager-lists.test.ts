/** List acceptance (design 259 §3–§7): `updateLists`, kept lists, uploads, `state.lists`. */
import { finalizeEvent, generateSecretKey, type NostrEvent } from "@nostr-push/protocol";
import { sampleMetadata } from "@nostr-push/protocol/fixtures";
import {
  createTestPush,
  FakeGateway,
  type FakeSigner,
  fakeSigner,
  idle,
  type TestPush,
  tamperedEvent,
} from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import { type AccountState, type ManagerState, STATE_KEY } from "../src/manager/state.ts";

const CREATE = /^\/v1\/subscriptions$/;
const LISTS = /^\/v1\/subscriptions\/[^/]+\/lists$/;
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A test push whose signer has a known secret key (to sign lists without prompts). */
const make = (over: Parameters<typeof createTestPush>[0] = {}) => {
  const sk = generateSecretKey();
  const t = createTestPush({ signer: fakeSigner({ secretKey: sk }), ...over });
  const list = (kind: number, createdAt: number, tags: string[][] = []): NostrEvent =>
    finalizeEvent({ kind, created_at: createdAt, tags, content: "" }, sk);
  return { t, sk, list };
};

const ready = async (t: TestPush) => {
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

/** Changes the stored account state (as another tab or earlier code would have left it). */
const patch = async (t: TestPush, f: (a: AccountState) => AccountState) => {
  const me = t.signer.pubkey;
  await t.store.updateValue?.(STATE_KEY, (s: ManagerState | undefined) => {
    const st = s as ManagerState;
    return { ...st, accounts: { ...st.accounts, [me]: f(st.accounts[me] as AccountState) } };
  });
};
const stored = async (t: TestPush) =>
  ((await t.store.getValue(STATE_KEY)) as ManagerState).accounts[t.signer.pubkey] as AccountState;

const subId = (t: TestPush) => t.push.state.applied?.id as string;
const posts = (t: TestPush) =>
  t.gateway
    .bodies("POST", LISTS)
    .map((b) => (b as { lists: NostrEvent[] }).lists.map((e) => e.kind));

describe("updateLists: checks", () => {
  it("rejects a bad id or signature, another kind and mixed authors with TypeError; nothing kept or sent", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const other = finalizeEvent(
      { kind: 10000, created_at: 1, tags: [], content: "" },
      generateSecretKey(),
    );
    for (const bad of [
      [tamperedEvent(list(10000, 5))],
      [{ ...list(10000, 5), id: "0".repeat(64) }],
      [list(1, 5)],
      [list(10000, 5), other],
      [{ kind: 10000 }],
    ]) {
      await expect(t.push.updateLists(bad as NostrEvent[])).rejects.toThrow(TypeError);
    }
    await expect(t.push.updateLists("x" as never)).rejects.toThrow(TypeError);
    expect(posts(t)).toEqual([]);
    expect(t.push.state.lists?.held).toEqual([]);
  });

  it("never calls the signer and sets no busy flag or lastOutcome", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    t.gateway.failNext({ status: 500 }, { method: "PATCH" });
    await t.push.setCategories(["mention"]);
    const failed = t.push.state.lastOutcome;
    expect(failed).not.toBeNull();
    const prompts = t.signer.prompts;
    const busy: unknown[] = [];
    const off = t.push.subscribe((s) => busy.push(s.busy));
    expect(await t.push.updateLists([list(10000, 5)])).toMatchObject({ ok: true });
    off();
    expect(t.signer.prompts).toBe(prompts);
    expect(busy.every((b) => b === null)).toBe(true);
    expect(t.push.state.lastOutcome).toBe(failed);
  });
});

describe("updateLists: what is sent", () => {
  it("sends the needed kinds newer than held; skips equal and older; state shows held, missing and last", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    expect(t.push.state.lists).toEqual({
      encryptedMutes: false,
      held: [],
      missing: [10000],
      last: null,
    });
    const mute = list(10000, 100);
    const r = await t.push.updateLists([mute]);
    expect(r).toMatchObject({ ok: true, value: { outcome: "ok", sent: [10000] } });
    expect(t.push.state.lists).toMatchObject({
      held: [{ kind: 10000, id: mute.id, createdAt: 100 }],
      missing: [],
      last: { outcome: "ok", sent: [10000] },
    });
    expect(await t.push.updateLists([mute])).toEqual({ ok: true, value: null });
    expect(await t.push.updateLists([list(10000, 50)])).toEqual({ ok: true, value: null });
    expect(posts(t)).toEqual([[10000]]);
    const newer = list(10000, 200);
    expect((await t.push.updateLists([list(10000, 150), newer])).ok).toBe(true);
    expect(posts(t)).toEqual([[10000], [10000]]);
    expect(t.gateway.lists(subId(t)).map((e) => e.id)).toEqual([newer.id]);
  });

  it("kind 3 is kept but not sent until some category uses follows; setFrom then sends it in the same call", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const follows = list(3, 100, [["p", "a".repeat(64)]]);
    expect(await t.push.updateLists([follows])).toEqual({ ok: true, value: null });
    expect(posts(t)).toEqual([]);
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    expect(posts(t)).toEqual([[3]]);
    expect(t.gateway.lists(subId(t)).map((e) => e.id)).toEqual([follows.id]);
    expect(t.push.state.lists?.missing).toEqual([10000]);
  });

  it("follows chosen with no kind 3 given: missing shows 3", async () => {
    const { t } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"], from: { reply: "follows" } });
    expect(t.push.state.lists?.missing).toEqual([3, 10000]);
  });

  it("public mutes off: 10000 is not needed; zap: kind 0 is", async () => {
    const gateway = new FakeGateway(undefined, {
      preferences: {
        ...sampleMetadata.preferences,
        categories: [...sampleMetadata.preferences.categories, "zap"],
      },
    });
    const { t, list } = make({ gateway });
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const sub = t.gateway.subs.get(subId(t));
    if (sub) {
      sub.settings.preferences.public_mute_list = false;
    }
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.lists?.missing).toEqual([]);
    expect(await t.push.updateLists([list(10000, 5), list(0, 5)])).toEqual({
      ok: true,
      value: null,
    });
    expect((await t.push.setCategories(["reply", "zap"])).ok).toBe(true);
    expect(posts(t)).toEqual([[0]]);
  });

  it("413 for the batch: each list alone; one still too large is partial/tooLarge and not resent", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"], from: { reply: "follows" } });
    const big = list(
      3,
      10,
      Array.from({ length: 200 }, (_, i) => ["p", i.toString(16).padStart(64, "0")]),
    );
    const mute = list(10000, 10);
    t.gateway.maxBodyBytes = JSON.stringify({ lists: [big] }).length - 1;
    const r = await t.push.updateLists([big, mute]);
    expect(r).toMatchObject({
      ok: true,
      value: { outcome: "partial", detail: "tooLarge", sent: [10000] },
    });
    expect(t.gateway.lists(subId(t)).map((e) => e.kind)).toEqual([10000]);
    const n = t.gateway.seen.length;
    const last = t.push.state.lists?.last;
    t.clock.advance(1000);
    // Only the too-large list is due, as recorded: nothing sent, `last` unchanged.
    expect(await t.push.updateLists([big])).toEqual({ ok: true, value: null });
    expect(t.gateway.seen.length).toBe(n);
    expect(t.push.state.lists?.last).toEqual(last);
    expect(t.push.state.lists?.missing).toEqual([3]);
  });

  it("relay sources: 10002 with nip65_read, 10050 with dm and dm_relays", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await patch(t, (a) => ({
      ...a,
      applied: {
        ...(a.applied as NonNullable<AccountState["applied"]>),
        dm: true,
        relays: { nip65_read: true, dm_relays: true } as never,
      },
    }));
    await t.push.updateLists([list(10002, 5), list(10050, 5)]);
    expect(posts(t)).toEqual([[10002, 10050]]);
  });

  it("a registration taken over without applied needs 10000 (the defaults)", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await patch(t, ({ applied: _a, ...a }) => a);
    expect(await t.push.updateLists([list(3, 5), list(10000, 5)])).toMatchObject({
      ok: true,
      value: { sent: [10000] },
    });
    expect((await stored(t)).lists?.held?.map((r) => r.kind)).toEqual([10000]);
  });

  it("old stored state without the new fields: held empty, lists sent once", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await patch(t, ({ lists: _l, ...a }) => {
      const {
        lists: _x,
        publicMuteList: _m,
        ...applied
      } = a.applied as NonNullable<AccountState["applied"]>;
      return { ...a, applied };
    });
    await t.push.start();
    expect(t.push.state.lists).toEqual({
      encryptedMutes: false,
      held: [],
      missing: [10000],
      last: null,
    });
    const mute = list(10000, 5);
    expect((await t.push.updateLists([mute])).ok).toBe(true);
    expect(await t.push.updateLists([mute])).toEqual({ ok: true, value: null });
    expect(posts(t)).toEqual([[10000]]);
  });

  it("a held ref newer than the one sent is not overwritten", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const v1 = list(10000, 5);
    const v2 = list(10000, 9);
    const held = t.gateway.hold({ method: "POST", path: LISTS });
    const sending = t.push.updateLists([v1]);
    await held.reached;
    // Meanwhile another tab recorded v2.
    await patch(t, (a) => ({
      ...a,
      applied: {
        ...(a.applied as NonNullable<AccountState["applied"]>),
        lists: [{ kind: 10000, id: v2.id, created_at: 9 }],
      },
    }));
    held.release();
    expect((await sending).ok).toBe(true);
    expect((await stored(t)).applied?.lists).toEqual([{ kind: 10000, id: v2.id, created_at: 9 }]);
  });

  it("an upload failing after a successful setFrom: setFrom ok, last failed", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await t.push.updateLists([list(3, 5)]);
    t.gateway.failNext({ status: 503 }, { method: "POST", path: LISTS });
    expect((await t.push.setFrom({ reply: "follows" })).ok).toBe(true);
    expect(t.push.state.lists).toMatchObject({
      missing: [3, 10000],
      last: { outcome: "retryLater", sent: [] },
    });
  });

  it("a failed upload is in last (not lastOutcome) and the next upkeep retries it", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    t.gateway.failNext({ status: 503 }, { method: "POST", path: LISTS });
    expect(await t.push.updateLists([list(10000, 5)])).toMatchObject({
      ok: false,
      reason: "retryLater",
    });
    expect(t.push.state.lists?.last).toMatchObject({ outcome: "retryLater", sent: [] });
    expect(t.push.state.lastOutcome).toBeNull();
    t.clock.advance(3_600_001);
    t.document.dispatch("visibilitychange");
    await idle(t.push);
    await tick();
    expect(t.push.state.lists?.last).toMatchObject({ outcome: "ok", sent: [10000] });
  });
});

describe("lists and creates", () => {
  it("lists given while off are sent after enable's create", async () => {
    const { t, list } = make();
    await ready(t);
    const mute = list(10000, 7);
    expect(await t.push.updateLists([mute])).toEqual({ ok: true, value: null });
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.gateway.lists(subId(t)).map((e) => e.id)).toEqual([mute.id]);
    expect(t.push.state.lists).toMatchObject({
      missing: [],
      last: { outcome: "ok", sent: [10000] },
    });
  });

  it("a list given while the create waits is sent after it", async () => {
    const { t, list } = make();
    await ready(t);
    const held = t.gateway.hold({ method: "POST", path: CREATE });
    const enabling = t.push.enable({ categories: ["reply"] });
    await held.reached;
    expect(await t.push.updateLists([list(10000, 7)])).toEqual({ ok: true, value: null });
    held.release();
    expect((await enabling).ok).toBe(true);
    expect(posts(t)).toEqual([[10000]]);
  });

  it("a 200 re-create (repair after an invalid token) ignores lists in the body: they are sent after it", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const mute = list(10000, 7);
    await t.push.updateLists([mute]);
    const sub = t.gateway.subs.get(subId(t));
    if (!sub) {
      throw new Error("no sub");
    }
    // The gateway lost the list and the token: repair re-creates (same endpoint: 200).
    delete sub.lists;
    sub.settings.lists = [];
    sub.token = "rotated-elsewhere";
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.gateway.lists(subId(t)).map((e) => e.id)).toEqual([mute.id]);
    expect(posts(t)).toHaveLength(2);
  });

  it("repair's re-create of a lost subscription sends the kept lists", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await t.push.updateLists([list(10000, 7)]);
    t.gateway.subs.clear();
    expect((await t.push.repair()).ok).toBe(true);
    expect(t.gateway.lists(subId(t)).map((e) => e.kind)).toEqual([10000]);
  });
});

describe("accounts and tabs", () => {
  it("another enabled account's lists go to its own registration; the active account's state is unchanged", async () => {
    const skA = generateSecretKey();
    const a = fakeSigner({ secretKey: skA });
    const b: FakeSigner = fakeSigner();
    const signers = new Map([
      [a.pubkey, a],
      [b.pubkey, b],
    ]);
    const t = createTestPush({ signer: a, options: { signer: (acct) => signers.get(acct) } });
    await t.push.start();
    await t.push.setAccount(a.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const subA = subId(t);
    await t.push.setAccount(b.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const prompts = a.prompts + b.prompts;
    const mute = finalizeEvent({ kind: 10000, created_at: 9, tags: [], content: "" }, skA);
    expect(await t.push.updateLists([mute])).toMatchObject({ ok: true, value: { sent: [10000] } });
    expect(t.gateway.lists(subA).map((e) => e.id)).toEqual([mute.id]);
    expect(t.push.state.lists?.held).toEqual([]);
    expect(a.prompts + b.prompts).toBe(prompts);
    await t.push.setAccount(a.pubkey);
    expect(t.push.state.lists?.held).toEqual([{ kind: 10000, id: mute.id, createdAt: 9 }]);
  });

  it("lists of an account not enabled here are kept and sent when it is enabled", async () => {
    const { t, list } = make();
    await t.push.start();
    const mute = list(10000, 3);
    expect(await t.push.updateLists([mute])).toEqual({ ok: true, value: null });
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.gateway.lists(subId(t)).map((e) => e.id)).toEqual([mute.id]);
  });

  it("another tab sees held and last", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const b = createTestPush({
      gateway: t.gateway,
      signer: t.signer,
      store: t.store,
      pushManager: t.pushManager,
      notification: t.notification,
      locks: t.locks,
      channels: t.channels,
      clock: t.clock,
    });
    await ready(b);
    const mute = list(10000, 4);
    await t.push.updateLists([mute]);
    await tick();
    expect(b.push.state.lists).toMatchObject({
      held: [{ kind: 10000, id: mute.id, createdAt: 4 }],
      missing: [],
      last: { outcome: "ok", sent: [10000] },
    });
  });

  it("sub changed without applied (another tab, repair): the next upload records held, sends once", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    // `applied` still belongs to an earlier subscription.
    await patch(t, (a) => ({
      ...a,
      applied: { ...(a.applied as NonNullable<AccountState["applied"]>), id: "earlier" },
    }));
    const mute = list(10000, 5);
    expect(await t.push.updateLists([mute])).toMatchObject({ ok: true, value: { sent: [10000] } });
    expect(t.push.state.lists).toMatchObject({
      held: [{ kind: 10000, id: mute.id, createdAt: 5 }],
      missing: [],
      last: { outcome: "ok", sent: [10000] },
    });
    expect(await t.push.updateLists([mute])).toEqual({ ok: true, value: null });
    t.clock.advance(3_600_001);
    t.document.dispatch("visibilitychange");
    await idle(t.push);
    await tick();
    expect(posts(t)).toEqual([[10000]]);
    expect((await stored(t)).applied?.id).toBe("earlier");
  });

  it("disable during an upload: nothing is recorded for it", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const held = t.gateway.hold({ method: "POST", path: LISTS });
    const sending = t.push.updateLists([list(10000, 5)]);
    await held.reached;
    const off = t.push.disable();
    held.release();
    await sending;
    expect((await off).ok).toBe(true);
    const a = await stored(t);
    expect(a.lists).toBeUndefined();
  });

  it("withClient keeps held lists", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const mute = list(10000, 5);
    await t.push.updateLists([mute]);
    expect((await t.push.withClient(async () => null)).ok).toBe(true);
    expect(t.push.state.lists?.held).toEqual([{ kind: 10000, id: mute.id, createdAt: 5 }]);
  });

  it("calls for one account are serialised: two calls with the same list send it once", async () => {
    const { t, list } = make();
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    const mute = list(10000, 4);
    await Promise.all([t.push.updateLists([mute]), t.push.updateLists([mute])]);
    expect(posts(t)).toEqual([[10000]]);
  });

  it("log lines only when something was sent or failed, codes only", async () => {
    const lines: string[] = [];
    const { t, list } = make({ options: { log: (op, s) => lines.push(`${op} ${s}`) } });
    await ready(t);
    await t.push.enable({ categories: ["reply"] });
    await t.push.updateLists([list(3, 1)]);
    await t.push.updateLists([list(10000, 1)]);
    expect(lines.filter((l) => l.startsWith("updateLists"))).toEqual(["updateLists ok"]);
  });
});
