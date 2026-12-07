import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { IndexedDbRecordStore, MemoryRecordStore, type RecordStore } from "../src/index.ts";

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

describe.each<[string, () => RecordStore]>([
  ["IndexedDB", () => new IndexedDbRecordStore({ indexedDB: new IDBFactory() })],
  ["memory", () => new MemoryRecordStore()],
])("updateRecord (%s)", (_name, make) => {
  const r = { gateway: "g", sub: "s", to: "t", token: "x", retired: false, createdAt: 1 };

  it("applies or skips a conditional change atomically", async () => {
    const s = make();
    await s.putRecord(r);
    const ok = await s.updateRecord("g", "s", "t", (cur) =>
      cur?.token === "x" ? { ...cur, expiresAt: 5 } : undefined,
    );
    expect(ok?.expiresAt).toBe(5);
    await s.putRecord({ ...r, token: "y" });
    const skipped = await s.updateRecord("g", "s", "t", (cur) =>
      cur?.token === "x" ? { ...cur, expiresAt: 9 } : undefined,
    );
    expect(skipped).toMatchObject({ token: "y" });
    expect((await s.getRecord("g", "s", "t"))?.expiresAt).toBeUndefined();
    expect(await s.updateRecord("g", "nope", "t", (cur) => cur)).toBeUndefined();
    await expect(
      s.updateRecord("g", "s", "t", (cur) => (cur ? { ...cur, sub: "other" } : undefined)),
    ).rejects.toThrow("key");
    expect((await s.getRecord("g", "s", "t"))?.token).toBe("y");
  });

  it("serialises concurrent updates", async () => {
    const s = make();
    await s.putRecord({ ...r, createdAt: 0 });
    await Promise.all(
      Array.from({ length: 10 }, () =>
        s.updateRecord("g", "s", "t", (cur) =>
          cur ? { ...cur, createdAt: cur.createdAt + 1 } : undefined,
        ),
      ),
    );
    expect((await s.getRecord("g", "s", "t"))?.createdAt).toBe(10);
  });
});
