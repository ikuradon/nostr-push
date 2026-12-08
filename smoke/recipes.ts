/**
 * The README's Svelte, React and Vue recipes, mounted with the real frameworks in Chromium
 * (`pnpm smoke`; `node recipes.ts <README>` checks another copy). The docs test only type-checks
 * their scripts; this clicks the rendered components. The recipe's `./push` module is replaced
 * by a fake manager whose state the checks set and whose operations succeed or fail on demand;
 * `./outcome` is the README's own block, `@nostr-push/sdk/manager` the real module.
 *
 * What it holds the recipes to: a checkbox shows the state, not the click (Cancel, a failed
 * `setDm` or `setCategories` leave it as it was); the boxes are disabled while `on` with
 * unknown settings, with "Load settings" offered; when the push server still sends DM but the
 * choice is off (taken over from earlier code, or a failed turn-off), the page says so and
 * offers Keep (through the statements) or Turn off instead of only "Repair", and not while an
 * operation runs (every turn-off of DM passes through that state).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, type Loader, type Plugin } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { compile } from "svelte/compiler";
import { compileScript, parse } from "vue/compiler-sfc";

const here = fileURLToPath(new URL(".", import.meta.url));
const readme =
  process.argv[2] ?? fileURLToPath(new URL("../packages/sdk/README.md", import.meta.url));
const say = (line: string) => process.stdout.write(`${line}\n`);

const MARKER = /^(?:\/\/|<!--)\s*file:\s*(\S+?)\s*(?:-->)?$/;
const block = (file: string): string => {
  for (const m of readFileSync(readme, "utf8").matchAll(/^```\w+\n([\s\S]*?)^```$/gm)) {
    const [first = "", ...rest] = (m[1] ?? "").split("\n");
    if (MARKER.exec(first.trim())?.[1] === file) {
      return rest.join("\n");
    }
  }
  throw new Error(`${readme}: no block "${file}"`);
};

/** The recipe's `./push`: a fake manager driven by `window.fake`. */
const FAKE_PUSH = `
const base = () => ({
  support: "supported", status: "on", busy: null, signer: "silent", permission: "granted",
  account: "${"a".repeat(64)}", otherAccounts: [], attention: null, lastOutcome: null,
  desired: { categories: ["reply"], dm: false }, applied: { categories: ["reply"], dm: false },
  gateway: { origin: "https://push.example.com", categories: ["reply", "mention"], dmOffered: true },
  deviceGateway: "https://push.example.com",
});
let state = Object.freeze(base());
const listeners = new Set();
const set = (patch) => {
  state = Object.freeze({ ...state, ...patch });
  for (const l of listeners) l(state);
};
const fake = { calls: [], fail: false, set };
window.fake = fake;
const op = (name, apply) => {
  fake.calls.push(name);
  if (fake.fail) return Promise.resolve({ ok: false, reason: "retryLater", action: "retry" });
  apply?.();
  return Promise.resolve({ ok: true, value: null });
};
export const push = {
  get state() { return state; },
  getSnapshot: () => state,
  subscribe(l) { listeners.add(l); l(state); return () => listeners.delete(l); },
  createDmConsent() { fake.calls.push("createDmConsent"); return { consent: true }; },
  setDm: (v) => op(v === false ? "setDm false" : "setDm token",
    () => set({ desired: { ...state.desired, dm: v !== false } })),
  setCategories: (c) => op("setCategories " + c.join(","),
    () => set({ desired: { ...state.desired, categories: c } })),
  enable: () => op("enable"), disable: () => op("disable"),
  refresh: () => op("refresh"), repair: () => op("repair"),
};
`;

interface Fake {
  calls: string[];
  fail: boolean;
  set(patch: object): void;
}
declare global {
  interface Window {
    fake: Fake;
  }
}

const virtual = (files: Record<string, { contents: string; loader: Loader }>): Plugin => ({
  name: "recipe",
  setup(b) {
    b.onResolve({ filter: /^\.\/[\w.]+$/ }, (a) => {
      const name = a.path.slice(2);
      return files[name] ? { path: name, namespace: "recipe" } : undefined;
    });
    b.onLoad({ filter: /.*/, namespace: "recipe" }, (a) => ({
      ...(files[a.path] as { contents: string; loader: Loader }),
      resolveDir: here,
    }));
  },
});

const bundle = async (component: { contents: string; loader: Loader }, mount: string) => {
  const out = await build({
    stdin: { contents: mount, resolveDir: here, loader: "js" },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    conditions: ["@nostr-push/source"],
    jsx: "automatic",
    logLevel: "error",
    define: {
      "process.env.NODE_ENV": '"production"',
      __VUE_OPTIONS_API__: "false",
      __VUE_PROD_DEVTOOLS__: "false",
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
    },
    plugins: [
      virtual({
        component,
        push: { contents: FAKE_PUSH, loader: "js" },
        outcome: { contents: block("outcome.ts"), loader: "ts" },
      }),
    ],
  });
  return out.outputFiles[0]?.text ?? "";
};

const svelteSource = block("PushSettings.svelte");
const vue = parse(block("PushSettings.vue"), { filename: "PushSettings.vue" });
const apps = {
  svelte: await bundle(
    {
      contents: compile(svelteSource, { filename: "PushSettings.svelte", generate: "client" }).js
        .code,
      loader: "js",
    },
    `import { mount } from "svelte"; import C from "./component";
     mount(C, { target: document.getElementById("app") });`,
  ),
  react: await bundle(
    { contents: block("PushSettings.tsx"), loader: "tsx" },
    `import { createElement } from "react"; import { createRoot } from "react-dom/client";
     import { PushSettings } from "./component";
     createRoot(document.getElementById("app")).render(createElement(PushSettings));`,
  ),
  vue: await bundle(
    {
      contents: compileScript(vue.descriptor, { id: "recipe", inlineTemplate: true }).content,
      loader: "ts",
    },
    `import { createApp } from "vue"; import C from "./component";
     createApp(C).mount("#app");`,
  ),
};

/** Runs in the page: the rendered component, read the way a user sees it. */
const DOM = `
window.ui = {
  box: (name) => [...document.querySelectorAll("label")].find((l) => l.textContent.trim() === name)?.querySelector("input") ?? null,
  button: (name) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === name) ?? null,
  dialog: () => document.querySelector("dialog"),
  alert: () => document.querySelector('[role="alert"]')?.textContent ?? null,
  text: () => document.getElementById("app").textContent.replace(/\\s+/g, " "),
};
`;
interface Ui {
  box(name: string): HTMLInputElement | null;
  button(name: string): HTMLButtonElement | null;
  dialog(): HTMLDialogElement | null;
  alert(): string | null;
  text(): string;
}
declare global {
  interface Window {
    ui: Ui;
  }
}

type Step = (page: Page) => Promise<void>;
const click =
  (target: "box" | "button", name: string): Step =>
  async (page) => {
    const found = await page.evaluate(
      ([t, n]) => {
        const el = t === "box" ? window.ui.box(n) : window.ui.button(n);
        el?.click();
        return el !== null;
      },
      [target, name] as const,
    );
    assert.ok(found, `no ${target} "${name}"`);
  };
/** Waits until `fn` holds in the page, then lets the framework render once more. */
const until =
  (what: string, fn: () => boolean): Step =>
  async (page) => {
    await page.waitForFunction(fn, undefined, { timeout: 2_000 }).catch(() => {
      throw new Error(`timed out waiting for: ${what}`);
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
  };
const read = <T>(page: Page, fn: () => T) => page.evaluate(fn);

const checks: Record<string, (page: Page) => Promise<void>> = {
  "dm-box-unticked-after-cancel": async (page) => {
    await click("box", "Direct messages")(page);
    await until("the DM statements", () => window.ui.dialog() !== null)(page);
    assert.equal(await read(page, () => window.ui.box("Direct messages")?.checked), false);
    await click("button", "Cancel")(page);
    await until("the statements closed", () => window.ui.dialog() === null)(page);
    assert.equal(await read(page, () => window.ui.box("Direct messages")?.checked), false);
    assert.deepEqual(await read(page, () => window.fake.calls), ["createDmConsent"]);
  },
  "dm-box-unticked-after-failed-setDm": async (page) => {
    await page.evaluate(() => {
      window.fake.fail = true;
    });
    await click("box", "Direct messages")(page);
    await until("the DM statements", () => window.ui.dialog() !== null)(page);
    await click("button", "Agree")(page);
    await until("the failure shown", () => window.ui.alert() !== null)(page);
    assert.equal(await read(page, () => window.ui.box("Direct messages")?.checked), false);
    assert.deepEqual(await read(page, () => window.fake.calls), ["createDmConsent", "setDm token"]);
  },
  "dm-box-ticked-by-the-state-after-agree": async (page) => {
    await click("box", "Direct messages")(page);
    await until("the DM statements", () => window.ui.dialog() !== null)(page);
    await click("button", "Agree")(page);
    await until(
      "the DM box ticked",
      () => window.ui.box("Direct messages")?.checked === true,
    )(page);
    assert.equal(await read(page, () => window.ui.dialog()), null);
  },
  "dm-box-stays-ticked-after-failed-turn-off": async (page) => {
    await page.evaluate(() => {
      window.fake.set({ desired: { categories: ["reply"], dm: true } });
      window.fake.fail = true;
    });
    await until(
      "the DM box ticked",
      () => window.ui.box("Direct messages")?.checked === true,
    )(page);
    await click("box", "Direct messages")(page);
    await until("the failure shown", () => window.ui.alert() !== null)(page);
    assert.equal(await read(page, () => window.ui.box("Direct messages")?.checked), true);
    assert.equal(await read(page, () => window.ui.dialog()), null);
    assert.deepEqual(await read(page, () => window.fake.calls), ["setDm false"]);
  },
  "category-box-follows-the-state-after-failed-change": async (page) => {
    await page.evaluate(() => {
      window.fake.fail = true;
    });
    await click("box", "mention")(page);
    await until("the failure shown", () => window.ui.alert() !== null)(page);
    assert.equal(await read(page, () => window.ui.box("mention")?.checked), false);
    await click("box", "reply")(page);
    await until("the second change sent", () => window.fake.calls.length === 2)(page);
    assert.equal(await read(page, () => window.ui.box("reply")?.checked), true);
    assert.deepEqual(await read(page, () => window.fake.calls), [
      "setCategories reply,mention",
      "setCategories ",
    ]);
  },
  "category-box-ticked-by-the-state": async (page) => {
    await click("box", "mention")(page);
    await until("the mention box ticked", () => window.ui.box("mention")?.checked === true)(page);
    assert.equal(await read(page, () => window.ui.box("reply")?.checked), true);
  },
  "boxes-disabled-while-settings-unknown": async (page) => {
    await page.evaluate(() => window.fake.set({ desired: null, applied: null }));
    await until("Load settings", () => window.ui.button("Load settings") !== null)(page);
    assert.deepEqual(
      await read(page, () =>
        ["reply", "mention", "Direct messages"].map((n) => window.ui.box(n)?.disabled),
      ),
      [true, true, true],
    );
    await click("button", "Load settings")(page);
    await until("refresh called", () => window.fake.calls.includes("refresh"))(page);
  },
  "dm-still-on-notice-offers-keep": async (page) => {
    await page.evaluate(() =>
      window.fake.set({
        applied: { categories: ["reply"], dm: true },
        desired: { categories: ["reply"], dm: false },
        attention: "pending",
      }),
    );
    await until("the DM notice", () =>
      window.ui.text().includes("Direct message notifications are still on at the push server"),
    )(page);
    assert.equal(await read(page, () => window.ui.button("Repair")), null);
    await click("button", "Keep them")(page);
    await until("the DM statements", () => window.ui.dialog() !== null)(page);
    await click("button", "Agree")(page);
    await until(
      "the DM box ticked",
      () => window.ui.box("Direct messages")?.checked === true,
    )(page);
    assert.deepEqual(await read(page, () => window.fake.calls), ["createDmConsent", "setDm token"]);
  },
  "dm-still-on-notice-hidden-while-busy-then-turn-off": async (page) => {
    // A turn-off of DM in flight: applied still has DM, the choice is off.
    await page.evaluate(() =>
      window.fake.set({
        applied: { categories: ["reply"], dm: true },
        desired: { categories: ["reply"], dm: false },
        attention: "pending",
        busy: "update",
      }),
    );
    await until(
      "the busy state rendered",
      () => window.ui.button("Turn off")?.disabled === true,
    )(page);
    assert.equal(await read(page, () => window.ui.text().includes("still on at the push")), false);
    assert.equal(await read(page, () => window.ui.button("Keep them")), null);
    // It failed: the notice shows, and its Turn off retries.
    await page.evaluate(() => window.fake.set({ busy: null }));
    await until("the DM notice", () => window.ui.button("Turn them off") !== null)(page);
    await click("button", "Turn them off")(page);
    await until("repair called", () => window.fake.calls.includes("repair"))(page);
  },
  "repair-offered-for-attention-repair": async (page) => {
    await page.evaluate(() => window.fake.set({ attention: "repair" }));
    await until("Repair", () => window.ui.button("Repair") !== null)(page);
    await click("button", "Repair")(page);
    await until("repair called", () => window.fake.calls.includes("repair"))(page);
  },
};

let failed = 0;
let browser: Browser | undefined;
try {
  browser = await chromium.launch({
    channel: "chromium",
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" },
  });
  for (const [framework, code] of Object.entries(apps)) {
    for (const [name, check] of Object.entries(checks)) {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      try {
        await page.setContent('<!doctype html><div id="app"></div>');
        await page.addScriptTag({ content: DOM });
        await page.addScriptTag({ content: code });
        await page.waitForFunction(() => window.ui.box("Direct messages") !== null, undefined, {
          timeout: 5_000,
        });
        await check(page);
        assert.deepEqual(errors, [], "page errors");
        say(`PASS ${framework} ${name}`);
      } catch (e) {
        failed++;
        say(`FAIL ${framework} ${name}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser?.close();
}
const total = Object.keys(apps).length * Object.keys(checks).length;
say(`recipes: ${total - failed}/${total} passed`);
process.exitCode = failed === 0 ? 0 : 1;
