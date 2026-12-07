// Bundle-size check: each entry is bundled, minified and gzipped, and compared with its budget
// in size-budget.json (KB = 1024 bytes). `node scripts/size.mjs [budget file]`; exits 1 when an
// entry is over budget or has none. To add an entry, add it here and in size-budget.json.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

/** An app that imports only `names` from `from` (re-exported, so they are not shaken out). */
const app = (from, names) => ({
  stdin: { contents: `export { ${names.join(", ")} } from "${from}";`, resolveDir: root },
  format: "esm",
});

const ENTRIES = {
  "l1-minimal": app("./packages/sdk/src/index.ts", [
    "NostrPushClient",
    "IndexedDbRecordStore",
    "subscribeWithKey",
    "tapIdFromHash",
    "takeNotificationTap",
    "checkTappedEvent",
  ]),
  // The managed API (budget: l1-minimal + 12 KB, design §13).
  manager: app("./packages/sdk/src/manager/index.ts", ["createNostrPush"]),
  // As shipped for importScripts (packages/sw/build.mjs).
  "sw-iife": { entryPoints: ["packages/sw/src/iife.ts"], format: "iife" },
};

const gzipBytes = async (entry) => {
  const out = await build({
    ...entry,
    absWorkingDir: root,
    bundle: true,
    minify: true,
    target: "es2022",
    conditions: ["@nostr-push/source"],
    write: false,
    logLevel: "warning",
  });
  return gzipSync(out.outputFiles[0].contents).length;
};

const budgetFile = process.argv[2] ?? new URL("../size-budget.json", import.meta.url);
const budgets = JSON.parse(await readFile(budgetFile, "utf8"));
const names = [...new Set([...Object.keys(ENTRIES), ...Object.keys(budgets)])];

const row = (...cells) =>
  process.stdout.write(`${cells[0].padEnd(16)}${cells[1].padStart(10)}${cells[2].padStart(10)}\n`);
const kb = (n) => `${n.toFixed(1)} KB`;

row("entry", "min+gz", "budget");
for (const name of names) {
  const entry = ENTRIES[name];
  const budget = budgets[name];
  if (!entry || typeof budget !== "number") {
    console.error(`${name}: needs both an entry in scripts/size.mjs and a budget`);
    process.exitCode = 1;
    continue;
  }
  const size = (await gzipBytes(entry)) / 1024;
  row(name, kb(size), kb(budget));
  if (size > budget) {
    console.error(`${name}: ${kb(size)} is over its budget of ${kb(budget)}`);
    process.exitCode = 1;
  }
}
