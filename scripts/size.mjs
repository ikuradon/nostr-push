// Bundle-size check: each entry is bundled, minified and gzipped, and compared with its budget
// in size-budget.json (KB = 1024 bytes), and with its cap (`caps`: at most KiB over another
// entry measured in the same run; design §17). `node scripts/size.mjs [budget file]`; exits 1
// when an entry is over budget or has none, over its cap, a capped entry has no cap, or an entry
// bundles a module it must not (`forbid`). To add an entry, add it here and in size-budget.json. `node scripts/size.mjs --inputs <entry>` lists the
// modules an entry bundles, one per line.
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
  // The managed API with the built-in verifier (cap: l1-minimal + 17.7 KiB, size-budget.json).
  manager: { ...app("./packages/sdk/src/manager/index.ts", ["createNostrPush"]), capped: true },
  // The managed API with an app-supplied verifier: no curve code (cap: l1-minimal + 12 KiB).
  "manager-core": {
    capped: true,
    stdin: {
      contents: [
        `import { createNostrPush } from "./packages/sdk/src/manager/core-index.ts";`,
        `export const create = (opts) => createNostrPush({ ...opts, verifier: () => true });`,
      ].join("\n"),
      resolveDir: root,
    },
    format: "esm",
    forbid: ["@noble/curves"],
  },
  // manager-core for apps whose users' relays call the push server (NIP-9A), switched on.
  "manager-nip9a": {
    stdin: {
      contents: [
        `import { createNostrPush } from "./packages/sdk/src/nip9a/index.ts";`,
        `export const create = (opts) => createNostrPush({ ...opts, verifier: () => true, nip9a: true });`,
      ].join("\n"),
      resolveDir: root,
    },
    format: "esm",
    forbid: ["@noble/curves"],
  },
  // As shipped for importScripts (packages/sw/build.mjs).
  "sw-iife": { entryPoints: ["packages/sw/src/iife.ts"], format: "iife" },
};

const bundle = async ({ forbid: _, capped: __, ...entry }) => {
  const out = await build({
    ...entry,
    absWorkingDir: root,
    bundle: true,
    minify: true,
    target: "es2022",
    conditions: ["@nostr-push/source"],
    write: false,
    metafile: true,
    logLevel: "warning",
  });
  return {
    bytes: gzipSync(out.outputFiles[0].contents).length,
    // Modules that put code in the bundle (an import that is shaken out entirely does not).
    inputs: Object.values(out.metafile.outputs).flatMap((o) =>
      Object.entries(o.inputs)
        .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
        .map(([input]) => input),
    ),
  };
};

if (process.argv[2] === "--inputs") {
  const entry = ENTRIES[process.argv[3]];
  if (!entry) {
    console.error(`unknown entry: ${process.argv[3]}`);
    process.exit(1);
  }
  process.stdout.write(`${(await bundle(entry)).inputs.join("\n")}\n`);
  process.exit(0);
}

const budgetFile = process.argv[2] ?? new URL("../size-budget.json", import.meta.url);
const { caps = {}, ...budgets } = JSON.parse(await readFile(budgetFile, "utf8"));
const names = [...new Set([...Object.keys(ENTRIES), ...Object.keys(budgets)])];

const row = (...cells) =>
  process.stdout.write(`${cells[0].padEnd(16)}${cells[1].padStart(10)}${cells[2].padStart(10)}\n`);
const kb = (n) => `${n.toFixed(1)} KB`;
const fail = (message) => {
  console.error(message);
  process.exitCode = 1;
};

/** Exact gzip bytes of every entry measured in this run. */
const measured = {};
row("entry", "min+gz", "budget");
for (const name of names) {
  const entry = ENTRIES[name];
  const budget = budgets[name];
  if (!entry || typeof budget !== "number") {
    fail(`${name}: needs both an entry in scripts/size.mjs and a budget`);
    continue;
  }
  const { bytes, inputs } = await bundle(entry);
  measured[name] = bytes;
  const size = bytes / 1024;
  row(name, kb(size), kb(budget));
  for (const banned of entry.forbid ?? []) {
    if (inputs.some((input) => input.includes(`/${banned}/`))) {
      fail(`${name}: bundles ${banned}`);
    }
  }
  if (size > budget) {
    fail(`${name}: ${kb(size)} is over its budget of ${kb(budget)}`);
  }
}

// Caps: `"entry": { "over": "other entry", "kib": n }`, i.e. at most n KiB more than the other
// entry measured above (exact bytes; the table shows bytes over the other entry and the cap).
row("cap (bytes)", "over", "cap");
const capped = Object.keys(ENTRIES).filter((name) => ENTRIES[name].capped);
for (const name of new Set([...capped, ...Object.keys(caps)])) {
  const cap = caps[name];
  const base = measured[cap?.over];
  if (!ENTRIES[name]?.capped || typeof cap?.kib !== "number" || base === undefined) {
    fail(`${name}: needs a cap over a measured entry, and only capped entries have one`);
    continue;
  }
  if (measured[name] === undefined) {
    continue; // Reported above.
  }
  const over = measured[name] - base;
  const limit = cap.kib * 1024;
  row(name, `${over}`, `${Math.floor(limit)}`);
  if (over > limit) {
    fail(`${name}: ${over} B over ${cap.over} is over its cap of ${cap.kib} KiB`);
  }
}
