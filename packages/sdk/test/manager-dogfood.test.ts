/** Fixes from the lumilumi dogfood (226 P2.5 findings B1, B2, F1-F13). */
import { createTestPush, type TestPush } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";
import type { NostrPushOptions, SignerPresence } from "../src/manager/index.ts";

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
