/** What the SDK and the Service Worker rely on in a `RecordStore`. */
import type { RecordStore, RoutingRecord, ValueUpdateResult } from "@nostr-push/sw/store";
import { tapKey } from "@nostr-push/sw/store";
import { takeNotificationTap } from "../tap.ts";
import { type ContractCase, check, equal } from "./contract.ts";

export interface RecordStoreContractOptions {
  /**
   * A second handle on the same data as `store` (another tab or the Service Worker, e.g. another
   * IndexedDB connection). Concurrent writes are then split over both. Default: `store` itself.
   */
  otherConnection?: (store: RecordStore) => RecordStore | Promise<RecordStore>;
}

const CONCURRENT = 20;
const GATEWAY = "https://push.example.com/v1";
const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);

const record = (over: Partial<RoutingRecord> = {}): RoutingRecord => ({
  gateway: GATEWAY,
  sub: "sub-1",
  to: ALICE,
  token: "token-1",
  retired: false,
  createdAt: 1,
  ...over,
});

const sorted = (records: RoutingRecord[]) =>
  [...records].sort((a, b) =>
    `${a.gateway} ${a.sub} ${a.to}` < `${b.gateway} ${b.sub} ${b.to}` ? -1 : 1,
  );

const updateValue = <T>(
  store: RecordStore,
  key: string,
  fn: (current: T | undefined) => T | undefined,
): Promise<ValueUpdateResult<T>> => {
  check(store.updateValue, "RecordStore.updateValue is missing: the manager needs it");
  return store.updateValue<T>(key, fn);
};

/**
 * Cases for a `RecordStore` implementation, including the atomicity of `updateRecord` and
 * `updateValue` and the once-only claim `takeNotificationTap` makes. `makeStore` is called once
 * per case and returns a new, empty store.
 *
 * ```ts
 * for (const c of recordStoreContract(() => new MyStore())) it(c.name, c.run);
 * ```
 */
export const recordStoreContract = (
  makeStore: () => RecordStore | Promise<RecordStore>,
  opts: RecordStoreContractOptions = {},
): ContractCase[] => {
  const one = (name: string, body: (a: RecordStore, b: RecordStore) => Promise<void>) => ({
    name,
    run: async () => {
      const store = await makeStore();
      await body(store, opts.otherConnection ? await opts.otherConnection(store) : store);
    },
  });

  return [
    one("records are kept per (gateway, sub, to), listed and deleted one by one", async (s) => {
      const all = [
        record(),
        record({ to: BOB, token: "token-2" }),
        record({ gateway: "https://other.example.com/v1", token: "token-3" }),
        record({ sub: "sub-2", token: "token-4" }),
      ];
      for (const r of all) {
        await s.putRecord(r);
      }
      for (const r of all) {
        equal(await s.getRecord(r.gateway, r.sub, r.to), r, "getRecord");
      }
      equal(await s.getRecord(GATEWAY, "sub-9", ALICE), undefined, "a missing record");
      equal(sorted(await s.listRecords()), sorted(all), "listRecords");
      await s.putRecord(record({ token: "token-5" }));
      equal(
        (await s.getRecord(GATEWAY, "sub-1", ALICE))?.token,
        "token-5",
        "putRecord replaces the record of the same key",
      );
      await s.deleteRecord(GATEWAY, "sub-1", ALICE);
      equal(await s.getRecord(GATEWAY, "sub-1", ALICE), undefined, "after deleteRecord");
      equal((await s.listRecords()).length, all.length - 1, "deleteRecord removes only one");
    }),

    one("what is stored and returned is a copy", async (s) => {
      const r = record();
      await s.putRecord(r);
      r.token = "changed by the caller";
      const read = await s.getRecord(GATEWAY, "sub-1", ALICE);
      check(read, "getRecord");
      equal(read.token, "token-1", "a record changed after putRecord");
      read.token = "changed by the reader";
      equal(
        (await s.getRecord(GATEWAY, "sub-1", ALICE))?.token,
        "token-1",
        "a returned record changed",
      );
      const value = { list: [1] };
      await s.setValue("k", value);
      value.list.push(2);
      equal(await s.getValue("k"), { list: [1] }, "a value changed after setValue");
    }),

    one("values: set, get, delete and list by prefix", async (s) => {
      await s.setValue("tap\nb", 2);
      await s.setValue("tap\na", 1);
      await s.setValue("tapx", 3);
      await s.setValue("other", { n: 4 });
      equal(await s.getValue("other"), { n: 4 }, "getValue");
      equal(await s.getValue("missing"), undefined, "a missing value");
      const listed = await s.listValues<number>("tap\n");
      equal(
        [...listed].sort((a, b) => (a.key < b.key ? -1 : 1)),
        [
          { key: "tap\na", value: 1 },
          { key: "tap\nb", value: 2 },
        ],
        "listValues returns the keys with the prefix only",
      );
      await s.deleteValue("tap\na");
      equal(await s.getValue("tap\na"), undefined, "after deleteValue");
      equal(await s.getValue("tap\nb"), 2, "deleteValue removes only one");
    }),

    one("updateRecord writes what its function returns, nothing for undefined", async (s) => {
      let seen: unknown = "not called";
      const none = await s.updateRecord(GATEWAY, "sub-1", ALICE, (cur) => {
        seen = cur;
        return undefined;
      });
      equal([seen, none], [undefined, undefined], "a missing record");
      equal(await s.listRecords(), [], "nothing was written");
      await s.putRecord(record());
      const next = await s.updateRecord(GATEWAY, "sub-1", ALICE, (cur) =>
        cur ? { ...cur, retired: true } : undefined,
      );
      equal(next, record({ retired: true }), "the result");
      const kept = await s.updateRecord(GATEWAY, "sub-1", ALICE, () => undefined);
      equal(kept, record({ retired: true }), "an unchanged record is returned");
    }),

    one("updateRecord: concurrent updates are not lost", async (a, b) => {
      await a.putRecord(record({ createdAt: 0 }));
      await Promise.all(
        Array.from({ length: CONCURRENT }, (_, i) =>
          (i % 2 ? b : a).updateRecord(GATEWAY, "sub-1", ALICE, (cur) =>
            cur ? { ...cur, createdAt: cur.createdAt + 1 } : undefined,
          ),
        ),
      );
      equal((await a.getRecord(GATEWAY, "sub-1", ALICE))?.createdAt, CONCURRENT, "the count");
    }),

    one("updateValue writes what its function returns, nothing for undefined", async (s) => {
      let seen: unknown = "not called";
      const none = await updateValue(s, "k", (cur) => {
        seen = cur;
        return undefined;
      });
      equal([seen, none.written, none.value], [undefined, false, undefined], "a missing value");
      const written = await updateValue<{ n: number }>(s, "k", () => ({ n: 1 }));
      equal([written.written, written.value], [true, { n: 1 }], "a first write");
      const kept = await updateValue(s, "k", () => undefined);
      equal([kept.written, kept.value], [false, { n: 1 }], "nothing written");
      equal(await s.getValue("k"), { n: 1 }, "the stored value");
    }),

    one("updateValue: a function that throws writes nothing and rejects", async (s) => {
      await s.setValue("k", 1);
      const failure = new Error("from the function");
      let rejected: unknown;
      try {
        await updateValue<number>(s, "k", () => {
          throw failure;
        });
      } catch (e) {
        rejected = e;
      }
      check(rejected === failure, "updateValue must reject with the function's own error");
      equal(await s.getValue("k"), 1, "the stored value");
    }),

    one("updateValue is atomic: concurrent updates are not lost", async (a, b) => {
      await Promise.all(
        Array.from({ length: CONCURRENT }, (_, i) =>
          updateValue<number>(i % 2 ? b : a, "k", (cur) => (cur ?? 0) + 1),
        ),
      );
      equal(await a.getValue("k"), CONCURRENT, "the count");
    }),

    one("updateValue: of concurrent claims exactly one writes", async (a, b) => {
      await a.setValue("k", { claimed: false });
      const claims = await Promise.all(
        Array.from({ length: CONCURRENT }, (_, i) =>
          updateValue<{ claimed: boolean }>(i % 2 ? b : a, "k", (cur) =>
            cur && !cur.claimed ? { claimed: true } : undefined,
          ),
        ),
      );
      equal(claims.filter((c) => c.written).length, 1, "claims that wrote");
    }),

    one(
      "takeNotificationTap: of concurrent takes of one tap, exactly one gets it",
      async (a, b) => {
        check(a.updateValue && b.updateValue, "RecordStore.updateValue is missing");
        const id = "contract-tap-0123456789";
        const now = Math.floor(Date.now() / 1000);
        const tap = { gateway: null, sub: "sub-1", to: ALICE, type: "event", shownAt: now };
        await a.setValue(tapKey(id), tap);
        const taken = await Promise.all(
          Array.from({ length: 6 }, (_, i) => takeNotificationTap(i % 2 ? b : a, id, now)),
        );
        equal(taken.filter((t) => t !== undefined).length, 1, "pages that got the tap");
        equal(await a.getValue(tapKey(id)), undefined, "the record is removed");
      },
    ),
  ];
};
