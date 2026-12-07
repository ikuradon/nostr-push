// Bundles the worker into self-contained files: no runtime dependencies remain.
import { build } from "esbuild";

const common = {
  bundle: true,
  target: "es2022",
  conditions: ["@nostr-push/source"],
  legalComments: "inline",
  logLevel: "warning",
};

await build({ ...common, entryPoints: ["src/index.ts"], format: "esm", outfile: "dist/index.js" });
await build({ ...common, entryPoints: ["src/store.ts"], format: "esm", outfile: "dist/store.js" });
await build({
  ...common,
  entryPoints: ["src/messages.ts"],
  format: "esm",
  outfile: "dist/messages.js",
});
await build({
  ...common,
  entryPoints: ["src/iife.ts"],
  format: "iife",
  outfile: "dist/nostr-push-sw.js",
});
await build({
  ...common,
  entryPoints: ["src/iife.ts"],
  format: "iife",
  minify: true,
  outfile: "dist/nostr-push-sw.min.js",
});
