/**
 * The code of README.md's recipes and MIGRATION.md type-checks against the SDK's sources, so it
 * cannot rot. Every fenced block whose first line names a file (`// file: push.ts`, or
 * `<!-- file: PushSettings.vue -->`) is written out next to small local stubs of the framework
 * APIs it uses (no framework package is installed); Svelte and Vue components contribute their
 * `<script lang="ts">` part (templates are not checked). Then `tsc` checks them all.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sdk = fileURLToPath(new URL("..", import.meta.url));
const tsc = join(
  createRequire(import.meta.url).resolve("typescript/package.json"),
  "..",
  "bin",
  "tsc",
);

interface Snippet {
  doc: string;
  lang: string;
  file: string;
  code: string;
}

const MARKER = /^(?:\/\/|<!--)\s*file:\s*(\S+?)\s*(?:-->)?$/;

const blocks = (doc: string) =>
  [...readFileSync(join(sdk, doc), "utf8").matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map((m) => ({
    lang: m[1] ?? "",
    body: m[2] ?? "",
  }));

const snippets = (doc: string): Snippet[] =>
  blocks(doc).flatMap(({ lang, body }) => {
    const [first = "", ...rest] = body.split("\n");
    const name = MARKER.exec(first.trim())?.[1];
    if (!name) {
      return [];
    }
    if (lang === "svelte" || lang === "vue") {
      const script = /<script[^>]*lang="ts"[^>]*>([\s\S]*?)<\/script>/.exec(rest.join("\n"));
      if (!script?.[1]) {
        throw new Error(`${doc}: ${name} has no <script lang="ts">`);
      }
      const prelude = lang === "svelte" ? SVELTE_PRELUDE : "";
      return [{ doc, lang, file: `${name}.ts`, code: prelude + script[1] }];
    }
    return [{ doc, lang, file: name, code: rest.join("\n") }];
  });

/** Svelte 5 runes and the `$push` store subscription of the recipe component. */
const SVELTE_PRELUDE = `declare function $state<T>(initial: T): T;
declare function $derived<T>(value: T): T;
declare function $effect(fn: () => void): void;
declare const $push: import("@nostr-push/sdk/manager").PushState;
`;

/** The few framework APIs the recipes use, typed like the real ones (no package installed). */
const STUBS = `declare module "react" {
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T;
}
declare module "react/jsx-runtime" {
  export namespace JSX {
    interface Element {
      readonly type: unknown;
    }
    interface IntrinsicElements {
      [tag: string]: Record<string, unknown>;
    }
    interface ElementChildrenAttribute {
      children: unknown;
    }
  }
  export function jsx(type: unknown, props: unknown, key?: unknown): JSX.Element;
  export function jsxs(type: unknown, props: unknown, key?: unknown): JSX.Element;
  export const Fragment: unknown;
}
declare module "vue" {
  export interface ShallowRef<T> {
    value: T;
  }
  export interface ComputedRef<T> {
    readonly value: T;
  }
  export function shallowRef<T>(value: T): ShallowRef<T>;
  export function computed<T>(getter: () => T): ComputedRef<T>;
  export function onUnmounted(fn: () => void): void;
  export function watch<T>(source: () => T, cb: (value: T, old: T) => void): () => void;
}
declare module "nostr-login" {
  export function init(options: object): Promise<void>;
}
declare module "nostr-tools/pure" {
  export function verifyEvent(event: unknown): boolean;
}
declare module "@nostr-dev-kit/ndk" {
  type Event = import("@nostr-push/protocol").NostrEvent;
  export interface NDKEvent {
    rawEvent(): Event;
  }
  export interface NDKSubscription {
    on(type: "event", cb: (e: NDKEvent) => void): void;
    stop(): void;
  }
  export default class NDK {
    subscribe(
      filter: { kinds?: number[]; authors?: string[] },
      opts?: { closeOnEose?: boolean },
    ): NDKSubscription;
  }
}
declare module "rx-nostr" {
  type Event = import("@nostr-push/protocol").NostrEvent;
  export interface RxReq {
    emit(filter: { kinds?: number[]; authors?: string[] }): void;
    over(): void;
  }
  export function createRxBackwardReq(): RxReq;
  export interface RxNostr {
    use(req: RxReq): { subscribe(cb: (packet: { event: Event }) => void): unknown };
  }
}
`;

const TSCONFIG = {
  compilerOptions: {
    target: "es2023",
    lib: ["es2023", "dom", "dom.iterable"],
    module: "esnext",
    moduleResolution: "bundler",
    customConditions: ["@nostr-push/source"],
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    // Component scripts declare what only their templates use.
    noUnusedLocals: false,
    verbatimModuleSyntax: true,
    isolatedModules: true,
    allowImportingTsExtensions: true,
    jsx: "react-jsx",
    noEmit: true,
    skipLibCheck: true,
    types: ["node"],
  },
  include: ["*.ts", "*.tsx"],
};

/** Writes the snippets (and `extra` files) into a fresh directory of the package and runs tsc. */
const check = (all: Snippet[], extra: Record<string, string> = {}) => {
  // Inside the package, so `@nostr-push/sdk/...` resolves to this package's sources.
  mkdirSync(join(sdk, ".tmp"), { recursive: true });
  const dir = mkdtempSync(join(sdk, ".tmp", "snippets-"));
  try {
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(TSCONFIG));
    writeFileSync(join(dir, "stubs.d.ts"), STUBS);
    for (const s of all) {
      writeFileSync(join(dir, s.file), s.code);
    }
    for (const [file, code] of Object.entries(extra)) {
      writeFileSync(join(dir, file), code);
    }
    const r = spawnSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
    return { status: r.status, output: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("README and MIGRATION code type-checks", () => {
  const all = [...snippets("README.md"), ...snippets("MIGRATION.md")];

  it("finds the recipes, and every code block under Recipes names its file", () => {
    expect(all.map((s) => `${s.doc} ${s.file}`)).toEqual(
      expect.arrayContaining([
        "README.md push.ts",
        "README.md outcome.ts",
        "README.md PushSettings.svelte.ts",
        "README.md PushSettings.tsx",
        "README.md PushSettings.vue.ts",
        "README.md lazy.ts",
        "MIGRATION.md legacy-import.ts",
      ]),
    );
    expect(new Set(all.map((s) => s.file)).size).toBe(all.length);
    const readme = readFileSync(join(sdk, "README.md"), "utf8");
    const recipes = readme.slice(readme.indexOf("\n## Recipes"), readme.indexOf("\n## Testing"));
    const unnamed = [...recipes.matchAll(/^```(\w+)\n(.*)$/gm)].filter(
      (m) => !MARKER.test((m[2] ?? "").trim()),
    );
    expect(unnamed.map((m) => m[0])).toEqual([]);
  });

  it("tsc accepts them", () => {
    const r = check(all);
    expect(r.output).toBe("");
    expect(r.status).toBe(0);
  }, 60_000);

  it("tsc refuses a misuse next to them (the stubs and the SDK types are not `any`)", () => {
    const r = check(all, {
      "misuse.ts": [
        `import { push } from "./push";`,
        `void push.setCategories(["dm"]);`,
        `void push.enable({ dm: true });`,
      ].join("\n"),
      "misuse-react.tsx": [
        `import { useSyncExternalStore } from "react";`,
        `import { push } from "./push";`,
        `export const X = () => {`,
        `  const s = useSyncExternalStore(push.subscribe, push.getSnapshot);`,
        `  return <p>{s.nope}</p>;`,
        `};`,
      ].join("\n"),
    });
    expect(r.status).not.toBe(0);
    expect(r.output).toMatch(/misuse\.ts\(2,/);
    expect(r.output).toMatch(/misuse\.ts\(3,/);
    expect(r.output).toMatch(/misuse-react\.tsx\(5,/);
    expect(r.output).not.toMatch(/PushSettings|push\.ts|outcome\.ts|lazy\.ts|legacy/);
  }, 60_000);
});

/**
 * README's `lazy.ts`, run (not only type-checked) against a fake `@nostr-push/sdk/manager`
 * whose `start()` never resolves, as when the upkeep waits for another tab's lock (P5 D1, D4).
 */
describe("README lazy.ts runs", () => {
  interface FakeManager {
    calls: string[];
    handlers: ((click: unknown) => void)[];
  }
  interface Env {
    created: FakeManager[];
    swListeners: ((e: { data: unknown }) => void)[];
    lazy: {
      loadPush(): Promise<unknown>;
      routerReady(go: (path: string) => void): void;
      receive(data: unknown): void;
    };
  }

  /**
   * `href` is the page URL; `browser: "none"` evaluates the module with no `navigator` and no
   * `location` (server render), `"noServiceWorker"` with a `navigator` that has no Service Worker.
   */
  const load = async (
    href = "https://app.example/",
    browser: "full" | "none" | "noServiceWorker" = "full",
  ): Promise<Env> => {
    const { build } = await import("esbuild");
    const code = snippets("README.md").find((s) => s.file === "lazy.ts")?.code ?? "";
    const out = await build({
      stdin: { contents: code, loader: "ts", resolveDir: sdk },
      bundle: true,
      write: false,
      format: "iife",
      globalName: "lazy",
      conditions: ["@nostr-push/source"],
      logLevel: "error",
      plugins: [
        {
          name: "fake-manager",
          setup(b) {
            b.onResolve({ filter: /^@nostr-push\/sdk\/manager$/ }, () => ({
              path: "manager",
              namespace: "fake",
            }));
            b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
              loader: "js",
              contents: `export const createNostrPush = (opts) => {
                const m = { calls: ["create " + JSON.stringify(opts.listen)], handlers: [] };
                env.created.push(m);
                return Object.assign(m, {
                  setAccount: async (a) => { m.calls.push("setAccount " + a); },
                  start: () => { m.calls.push("start"); return new Promise(() => {}); },
                  handleMessage: async (d) => { m.calls.push("handleMessage " + d.type); return true; },
                  onNotificationClick: (h) => { m.calls.push("onNotificationClick"); m.handlers.push(h); return () => {}; },
                  dispose: () => {},
                });
              };`,
            }));
          },
        },
      ],
    });
    const env = { created: [], swListeners: [] } as unknown as Env;
    const navigator = {
      serviceWorker: {
        addEventListener: (_: string, l: (e: { data: unknown }) => void) => env.swListeners.push(l),
        startMessages: () => {},
      },
    };
    const run = new Function(
      "env",
      "navigator",
      "location",
      `${out.outputFiles[0]?.text}; return lazy;`,
    );
    env.lazy =
      browser === "none"
        ? run(env, undefined, undefined)
        : run(env, browser === "full" ? navigator : {}, new URL(href));
    return env;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("forwards a message without waiting for start(); clicks reach the router once it is ready", async () => {
    const env = await load();
    for (const l of env.swListeners) {
      l({ data: { type: "nostr-push:click", notification: {} } });
    }
    await settle();
    const [m] = env.created;
    expect(m?.calls).toEqual([
      `create {"serviceWorkerMessages":false}`,
      "setAccount undefined",
      "start",
      "handleMessage nostr-push:click",
    ]);
    // No handler until the router is ready: the manager keeps the click meanwhile.
    expect(m?.handlers).toHaveLength(0);
    const paths: string[] = [];
    env.lazy.routerReady((p) => paths.push(p));
    expect(m?.handlers).toHaveLength(1);
    m?.handlers[0]?.({ target: { id: "ab" }, forActiveAccount: true });
    m?.handlers[0]?.({ forActiveAccount: true });
    expect(paths).toEqual(["/e/ab", "/notifications"]);
  });

  it("evaluates without browser globals (server render) and without a Service Worker", async () => {
    for (const browser of ["none", "noServiceWorker"] as const) {
      const env = await load("https://app.example/#nostr-push-tap=abc", browser);
      expect(env.swListeners).toHaveLength(0);
      env.lazy.routerReady(() => {});
      await settle();
      // No tap fragment read without `location`; with it, the tap still loads the manager.
      expect(env.created).toHaveLength(browser === "none" ? 0 : 1);
    }
  });

  it("receive(data) takes messages an inline buffer kept: nostr-push ones only", async () => {
    const env = await load();
    env.lazy.receive({ type: "share-target" });
    await settle();
    expect(env.created).toHaveLength(0);
    env.lazy.receive({ type: "nostr-push:click", notification: {} });
    await settle();
    expect(env.created[0]?.calls).toContain("handleMessage nostr-push:click");
  });

  it("a router ready before the load gets the clicks of the manager loaded later (cold tap)", async () => {
    const env = await load("https://app.example/#nostr-push-tap=abc");
    const paths: string[] = [];
    env.lazy.routerReady((p) => paths.push(p));
    await env.lazy.loadPush();
    expect(env.created).toHaveLength(1);
    expect(env.created[0]?.handlers).toHaveLength(1);
    expect(env.created[0]?.calls).toContain("start");
  });
});

describe("the package ships what its docs link to (P5 D3)", () => {
  it("every relative link of README.md and MIGRATION.md is a file in package.json `files`", () => {
    const { files } = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")) as {
      files: string[];
    };
    const links = ["README.md", "MIGRATION.md"].flatMap((doc) =>
      [...readFileSync(join(sdk, doc), "utf8").matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
        .map((m) => m[1] ?? "")
        // Not URLs, and not the repository's files outside the package (the NIP).
        .filter((href) => !/^[a-z]+:/.test(href) && !href.startsWith("../")),
    );
    expect(links).toEqual(expect.arrayContaining(["MIGRATION.md", "docs/ios-checklist.md"]));
    for (const href of links) {
      expect(readFileSync(join(sdk, href), "utf8").length, href).toBeGreaterThan(0);
      // README and LICENSE are always packed; anything else must be listed.
      const shipped =
        href === "README.md" || files.some((f) => href === f || href.startsWith(`${f}/`));
      expect(shipped, `${href} is not in files`).toBe(true);
    }
  });
});
