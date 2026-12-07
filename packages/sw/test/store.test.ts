import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { IndexedDbRecordStore } from "../src/index.ts";

(globalThis as { IDBKeyRange?: unknown }).IDBKeyRange ??= IDBKeyRange;

describe("IndexedDbRecordStore", () => {
  it("stores records and values", async () => {
    const s = new IndexedDbRecordStore({ indexedDB: new IDBFactory() });
    const r = { gateway: "g", sub: "s", to: "t", token: "x", retired: false, createdAt: 1 };
    await s.putRecord(r);
    expect(await s.getRecord("g", "s", "t")).toEqual(r);
    expect(await s.listRecords()).toEqual([r]);
    await s.setValue("activation\na", { code: 1 });
    await s.setValue("activation\nb", { code: 2 });
    await s.setValue("other", 3);
    expect((await s.listValues("activation\n")).map((v) => v.value)).toEqual([
      { code: 1 },
      { code: 2 },
    ]);
    await s.deleteRecord("g", "s", "t");
    expect(await s.getRecord("g", "s", "t")).toBeUndefined();
    s.close();
  });
});
