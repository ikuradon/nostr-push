/**
 * Regression tests for the PR #22 gate findings on the manager. Adapter (G1, G2) and
 * unit-level tests are next to the code they cover.
 */
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { MemoryRecordStore } from "@nostr-push/sw/store";
import { describe, expect, it } from "vitest";
import { SignerMismatchError } from "../src/index.ts";
import { createTestPush, FakeGateway, fakeSigner } from "../src/testing/index.ts";
import { verifyEvent } from "../src/verify.ts";

const ME = TEST_PUBKEYS.recipient;
const OTHER = TEST_PUBKEYS.author;

const until = async (cond: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error("condition not met");
    }
    await new Promise((r) => setTimeout(r, 2));
  }
};

const sent = (gateway: FakeGateway) => gateway.seen.filter((r) => r.method !== "GET");

describe("gate G3: the account changes while a NIP-98 request is prepared", () => {
  it.each([
    ["another account", OTHER],
    ["sign-out", null],
  ])("%s before the verifier resolves: accountMismatch, no request sent", async (_n, next) => {
    let release: ((v: boolean) => void) | undefined;
    const gateway = new FakeGateway();
    const t = createTestPush({
      gateway,
      signer: fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }),
      options: {
        verifier: (e) =>
          e.kind === 27235
            ? new Promise<boolean>((r) => {
                release = r;
              })
            : verifyEvent(e),
      },
    });
    await t.push.start();
    await t.push.setAccount(ME);
    const before = gateway.seen.length;
    const op = t.push.enable();
    await until(() => release !== undefined);
    const switched = t.push.setAccount(next);
    release?.(true);
    expect(await op).toMatchObject({ ok: false, reason: "accountMismatch" });
    await switched;
    expect(sent(gateway).length).toBe(0);
    expect(gateway.seen.slice(before).filter((r) => r.auth !== "none")).toEqual([]);
    t.push.dispose();
  });

  it("another account after signing, right before the create is sent: nothing sent", async () => {
    const gateway = new FakeGateway();
    let t: ReturnType<typeof createTestPush> | undefined;
    // The create's last step before the POST writes its pending id: switch accounts there.
    class SwitchingStore extends MemoryRecordStore {
      override async setValue<T>(key: string, value: T): Promise<void> {
        await super.setValue(key, value);
        if (key.startsWith("create\n")) {
          void t?.push.setAccount(OTHER);
        }
      }
    }
    t = createTestPush({
      gateway,
      store: new SwitchingStore(),
      signer: fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }),
    });
    await t.push.start();
    await t.push.setAccount(ME);
    expect(await t.push.enable()).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(sent(gateway)).toEqual([]);
    t.push.dispose();
  });

  it("the manager's operation client refuses a signed request once the account changed", async () => {
    const gateway = new FakeGateway();
    const t = createTestPush({
      gateway,
      signer: fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }),
    });
    await t.push.start();
    await t.push.setAccount(ME);
    expect((await t.push.enable()).ok).toBe(true);
    const gw = t.manager.gateway();
    if (!gw) {
      throw new Error("no gateway");
    }
    // An unbound signer: only the dispatch check stands between it and the gateway.
    const client = t.manager.client(fakeSigner({ secretKey: TEST_SECRET_KEYS.recipient }), gw, ME);
    expect(await client.list()).toHaveLength(1);
    const before = gateway.seen.length;
    void t.push.setAccount(OTHER);
    await expect(client.list()).rejects.toBeInstanceOf(SignerMismatchError);
    expect(gateway.seen.length).toBe(before);
    t.push.dispose();
  });
});
