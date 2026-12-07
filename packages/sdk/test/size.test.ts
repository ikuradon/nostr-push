import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/size.mjs", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("bundle size", () => {
  it("keeps every entry within its budget (size-budget.json)", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status, result.stdout).toBe(0);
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
