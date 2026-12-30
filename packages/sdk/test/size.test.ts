import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/size.mjs", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

/**
 * Every module esbuild reaches from a public entry (also what tree-shaking drops again), and
 * those that put code in the bundle.
 */
const modulesOf = async (entry: string) => {
  const out = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    format: "esm",
    conditions: ["@nostr-push/source"],
    write: false,
    metafile: true,
    logLevel: "warning",
  });
  return {
    reached: Object.keys(out.metafile.inputs),
    bundled: Object.values(out.metafile.outputs).flatMap((o) => Object.keys(o.inputs)),
  };
};
const testingKit = (i: string) => i.includes("src/testing/");

describe("@nostr-push/sdk/testing stays out of the other entries", () => {
  it.each([
    [".", "../src/index.ts"],
    ["./manager", "../src/manager/index.ts"],
    ["./manager/core", "../src/manager/core-index.ts"],
    ["./nip9a", "../src/nip9a/index.ts"],
  ])("%s reaches no testing module", async (_name, entry) => {
    const { reached, bundled } = await modulesOf(entry);
    expect(reached.length).toBeGreaterThan(5);
    expect([...reached, ...bundled].filter(testingKit)).toEqual([]);
  });

  it("the check sees the kit where it is, and the kit brings no test runner", async () => {
    const { reached } = await modulesOf("../src/testing/index.ts");
    expect(reached.filter(testingKit).length).toBeGreaterThan(5);
    expect(reached.filter((i) => /vitest|node:test|@vitest|jest|mocha/.test(i))).toEqual([]);
  });
});

describe("the entries of apps that do not ask for NIP-9A", () => {
  it.each([
    ["./manager", "../src/manager/index.ts"],
    ["./manager/core", "../src/manager/core-index.ts"],
    [".", "../src/index.ts"],
  ])("%s carries none of it", async (_name, entry) => {
    const { reached } = await modulesOf(entry);
    expect(reached.filter((i) => i.includes("src/nip9a/"))).toEqual([]);
  });
});

describe("bundle size", () => {
  it("keeps every entry within its budget (size-budget.json)", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status, result.stdout).toBe(0);
  });

  it("manager-core bundles no curve code (design §17); manager brings the built-in verifier", () => {
    const inputs = (entry: string) => {
      const result = run("--inputs", entry);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.split("\n").filter(Boolean);
    };
    const core = inputs("manager-core");
    expect(core.some((i) => i.includes("/src/manager/core.ts"))).toBe(true);
    expect(core.filter((i) => i.includes("/@noble/curves/"))).toEqual([]);
    expect(inputs("manager").some((i) => i.includes("/@noble/curves/"))).toBe(true);
  });

  const budgetFile = fileURLToPath(new URL("../../../size-budget.json", import.meta.url));
  type Cap = { over: string; kib: number };
  type Budgets = Record<string, number> & { caps: Record<string, Cap> };
  const realBudgets = (): Budgets => JSON.parse(readFileSync(budgetFile, "utf8"));
  /** Runs the check with a changed copy of size-budget.json. */
  const runWith = (change: (b: Budgets) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "size-"));
    try {
      const file = join(dir, "budget.json");
      const budgets = realBudgets();
      change(budgets);
      writeFileSync(file, JSON.stringify(budgets));
      return run(file);
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  it("enforces the owner's caps over l1-minimal (design §17; manager raised for designs 259 and 263)", () => {
    expect(realBudgets().caps).toEqual({
      manager: { over: "l1-minimal", kib: 17.7 },
      "manager-core": { over: "l1-minimal", kib: 12 },
    });
    const result = run();
    expect(result.stdout).toMatch(/^manager\s+\d+\s+18124$/m);
    expect(result.stdout).toMatch(/^manager-core\s+\d+\s+12288$/m);
  });

  it("fails when an entry is over its cap, even within its budget", () => {
    const result = runWith((b) => {
      b.caps = {
        manager: { over: "l1-minimal", kib: 1 },
        "manager-core": { over: "l1-minimal", kib: 1 },
      };
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^manager: \d+ B over l1-minimal is over its cap of 1 KiB$/m);
    expect(result.stderr).toMatch(
      /^manager-core: \d+ B over l1-minimal is over its cap of 1 KiB$/m,
    );
    expect(result.stderr).not.toMatch(/budget/);
  });

  it("fails when a capped entry has no cap, or a cap names no measured entry or an uncapped one", () => {
    const result = runWith((b) => {
      b.caps = {
        "manager-core": { over: "nothing", kib: 12 },
        "sw-iife": { over: "l1-minimal", kib: 1 },
      };
    });
    expect(result.status).toBe(1);
    for (const name of ["manager", "manager-core", "sw-iife"]) {
      expect(result.stderr).toMatch(new RegExp(`^${name}: needs a cap over a measured entry`, "m"));
    }
  });

  it("fails for an entry over budget, without one, or unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "size-"));
    try {
      const file = join(dir, "budget.json");
      writeFileSync(file, JSON.stringify({ "l1-minimal": 1, typo: 5 }));
      const result = run(file);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/l1-minimal: .* over its budget/);
      expect(result.stderr).toMatch(/sw-iife: needs both/);
      expect(result.stderr).toMatch(/typo: needs both/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
