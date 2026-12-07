import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

describe("importScripts bundle", () => {
  it("is self-contained and exposes nostrPushSW on the worker global", async () => {
    const out = await build({
      entryPoints: [new URL("../src/iife.ts", import.meta.url).pathname],
      bundle: true,
      format: "iife",
      write: false,
      conditions: ["@nostr-push/source"],
      logLevel: "silent",
    });
    const code = out.outputFiles[0]?.text ?? "";
    expect(code).not.toMatch(/\brequire\(|\bimport\s/);
    const ctx: Record<string, unknown> = {
      TextEncoder,
      TextDecoder,
      URL,
      Headers,
      Response,
      crypto,
    };
    ctx.self = ctx;
    ctx.globalThis = ctx;
    runInNewContext(code, ctx);
    const api = ctx.nostrPushSW as { installNostrPush: unknown };
    expect(typeof api.installNostrPush).toBe("function");
  });
});
