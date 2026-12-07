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

describe.each<[string, () => RecordStore]>([
  ["IndexedDB", () => new IndexedDbRecordStore({ indexedDB: new IDBFactory() })],
  ["memory", () => new MemoryRecordStore()],
])("updateValue (%s)", (_name, make) => {
  const update = <T>(s: RecordStore, key: string, fn: (cur: T | undefined) => T | undefined) => {
    if (!s.updateValue) {
      throw new Error("store has no updateValue");
    }
    return s.updateValue<T>(key, fn);
  };

  it("writes what fn returns, starting from a missing value", async () => {
    const s = make();
    expect(await update<{ n: number }>(s, "k", (cur) => ({ n: (cur?.n ?? 0) + 1 }))).toEqual({
      written: true,
      value: { n: 1 },
    });
    expect(await update<{ n: number }>(s, "k", (cur) => ({ n: (cur?.n ?? 0) + 1 }))).toEqual({
      written: true,
      value: { n: 2 },
    });
    expect(await s.getValue("k")).toEqual({ n: 2 });
  });

  it("writes nothing when fn returns undefined, even if it changed its argument", async () => {
    const s = make();
    expect(await update(s, "missing", () => undefined)).toEqual({
      written: false,
      value: undefined,
    });
    expect(await s.listValues("missing")).toEqual([]);
    await s.setValue("k", { n: 1 });
    const result = await update<{ n: number }>(s, "k", (cur) => {
      if (cur) {
        cur.n = 99;
      }
      return undefined;
    });
    expect(result).toEqual({ written: false, value: { n: 1 } });
    expect(await s.getValue("k")).toEqual({ n: 1 });
  });

  it("rejects with fn's error and keeps the stored value", async () => {
    const s = make();
    await s.setValue("k", 1);
    await expect(
      update(s, "k", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await s.getValue("k")).toBe(1);
  });

  it("rejects an async fn and keeps the stored value", async () => {
    const s = make();
    await s.setValue("k", { n: 1 });
    const asyncFn = (async () => ({ n: 2 })) as unknown as () => { n: number };
    await expect(update(s, "k", asyncFn)).rejects.toThrow(TypeError);
    expect(await s.getValue("k")).toEqual({ n: 1 });
  });

  it("does not lose a concurrent increment", async () => {
    const s = make();
    await s.setValue("k", 0);
    const inc = () => update<number>(s, "k", (cur) => (cur ?? 0) + 1);
    await Promise.all([inc(), inc()]);
    expect(await s.getValue("k")).toBe(2);
  });
});

describe("updateValue across IndexedDB connections", () => {
  it("is atomic between two stores on one database (page and worker)", async () => {
    const indexedDB = new IDBFactory();
    const a = new IndexedDbRecordStore({ indexedDB });
    const b = new IndexedDbRecordStore({ indexedDB });
    await a.setValue("k", 0);
    const inc = (s: IndexedDbRecordStore) => s.updateValue<number>("k", (cur) => (cur ?? 0) + 1);
    await Promise.all([inc(a), inc(b)]);
    expect(await a.getValue("k")).toBe(2);
    a.close();
    b.close();
  });
});
