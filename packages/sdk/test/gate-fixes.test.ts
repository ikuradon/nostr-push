/**
 * Regression tests for the PR #22 gate findings on the manager. Adapter (G1, G2) and
 * unit-level tests are next to the code they cover.
 */
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { createTestPush, FakeGateway, fakeSigner } from "@nostr-push/sdk/testing";
import {
  IndexedDbRecordStore,
  MemoryRecordStore,
  type RecordStore,
  tapKey,
} from "@nostr-push/sw/store";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { SignerMismatchError, takeNotificationTap } from "../src/index.ts";
import { createTestPushWithManager } from "../src/testing/test-push.ts";
import { verifyEvent } from "../src/verify.ts";

// listValues (tap pruning) uses the global IDBKeyRange.
(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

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
    const t = createTestPushWithManager({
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
    // Requests other than metadata reads (the upkeep of the account change reads it).
    const requests = () => gateway.seen.filter((s) => s.path !== "/.well-known/nostr-push.json");
    const before = requests().length;
    void t.push.setAccount(OTHER);
    await expect(client.list()).rejects.toBeInstanceOf(SignerMismatchError);
    expect(requests()).toHaveLength(before);
    t.push.dispose();
  });
});

describe("gate G5: a stored tap is taken once across tabs", () => {
  const ID = "Tap_id-0123456789abcd";
  const NOW = 1_764_720_000;
  const record = { v: 1, to: ME, sub: "s", id: "ab".repeat(32), kind: 1, shownAt: NOW - 5 };
  /** Two tabs: their own store objects (IndexedDB: own connections) on one database. */
  const shared: [string, () => [RecordStore, RecordStore]][] = [
    [
      "memory store",
      () => {
        const s = new MemoryRecordStore();
        return [s, s];
      },
    ],
    [
      "IndexedDB (two connections)",
      () => {
        const indexedDB = new IDBFactory();
        return [new IndexedDbRecordStore({ indexedDB }), new IndexedDbRecordStore({ indexedDB })];
      },
    ],
  ];

  it.each(shared)("%s: two concurrent takes, exactly one gets the record", async (_n, make) => {
    for (let round = 0; round < 5; round++) {
      const [a, b] = make();
      await a.setValue(tapKey(ID), record);
      const got = await Promise.all([
        takeNotificationTap(a, ID, NOW),
        takeNotificationTap(b, ID, NOW),
      ]);
      expect(got.filter((t) => t !== undefined)).toEqual([record]);
      expect(await a.getValue(tapKey(ID))).toBeUndefined();
    }
  });

  it("a store without updateValue keeps reading then deleting", async () => {
    const mem = new MemoryRecordStore();
    const plain: RecordStore = {
      getRecord: (...a) => mem.getRecord(...a),
      putRecord: (r) => mem.putRecord(r),
      updateRecord: (...a) => mem.updateRecord(...a),
      deleteRecord: (...a) => mem.deleteRecord(...a),
      listRecords: () => mem.listRecords(),
      getValue: (k) => mem.getValue(k),
      setValue: (k, v) => mem.setValue(k, v),
      deleteValue: (k) => mem.deleteValue(k),
      listValues: (p) => mem.listValues(p),
    };
    await plain.setValue(tapKey(ID), record);
    expect(await takeNotificationTap(plain, ID, NOW)).toEqual(record);
    expect(await takeNotificationTap(plain, ID, NOW)).toBeUndefined();
  });
});
