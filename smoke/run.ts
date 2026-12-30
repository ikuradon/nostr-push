/**
 * Headless-browser smoke of `@nostr-push/sdk/manager` (`pnpm smoke`; not part of `pnpm test`).
 *
 * Real: Chromium (new headless mode), IndexedDB (`IndexedDbRecordStore`, shared by the pages and
 * the Service Worker), Web Locks, BroadcastChannel (two pages of one origin = two tabs), the
 * Service Worker registration with the `@nostr-push/sw` IIFE build (`packages/sw/dist`), the
 * worker's `push` handler and notifications, SW → page messages, the cold-tap fragment, the
 * reference gateway from `packages/gateway` (loopback, temporary SQLite, NIP-98 checked, keys
 * generated for this run) with its in-process test relay, a second relay that calls the gateway
 * itself (NIP-9A), and the gateway's real Web Push sends (VAPID, `aes128gcm`) to a loopback push
 * service that decrypts them.
 *
 * Stubbed, and only these:
 * - `PushManager.subscribe` / `getSubscription` / `unsubscribe` in the pages: headless Chromium
 *   has no push service offline. The subscription has real P-256 keys and a loopback endpoint
 *   (the gateway's test push service, which keeps the private key).
 * - Push delivery to the browser: the decrypted payload is handed to the worker with the
 *   DevTools `ServiceWorker.deliverPushMessage` command (what the browser's push service would
 *   do), so the worker's own `push` handler runs.
 * - The notification click: headless Chromium cannot click a notification, so the worker runs
 *   its installed click handler on the shown notification (`smoke:click` in sw.js: the one
 *   `getNotifications()` lists, else the one its `showNotification` call showed, since Chromium
 *   sometimes drops a shown notification); a cold tap is a page opened on the URL the worker
 *   would open (`/#nostr-push-tap=<id>`).
 * - The signer: a test key behind the NIP-07 shape (page.ts).
 * - Notification permission is granted up front (no prompt can be answered headless).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, functionPolicy, Gateway, makeConfig } from "@nostr-push/gateway";
import {
  bytesToHex,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  KIND,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { build } from "esbuild";
import { type BrowserContext, chromium, type Page, type Route } from "playwright";
import { CallingRelay } from "../packages/gateway/test/support/calling-relay.ts";
import { PushService } from "../packages/gateway/test/support/push-service.ts";
import { relayPolicy, TestRelay } from "../packages/gateway/test/support/relay.ts";
import type { Smoke9a } from "./nip9a.ts";
import type { Smoke } from "./page.ts";

declare global {
  interface Window {
    smoke: Smoke;
    smoke9a: Smoke9a;
  }
}

/** A relay that takes registrations over its socket and calls the gateway (NIP-9A). */
class RegisteringRelay extends TestRelay {
  calling: CallingRelay | undefined;

  override publish(...[e, from]: Parameters<TestRelay["publish"]>): void {
    if (e.kind !== KIND.nip9aSubscription || !this.calling) {
      super.publish(e, from);
      return;
    }
    // Checked before it is accepted, and never served to anybody.
    void this.calling
      .take(e)
      .then(({ ok, message }) => from?.ws.send(JSON.stringify(["OK", e.id, ok, message])));
  }
}

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const STATE_KEY = "manager\nstate";
const TIMEOUT = 15_000;

const say = (line: string) => process.stdout.write(`${line}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async <T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
  timeoutMs = TIMEOUT,
): Promise<T> => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) {
      return v;
    }
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(50);
  }
};
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];
const gatewayLogs: string[] = [];
let pageLogs: string[] = [];
let t0 = Date.now();
/** Undone in reverse order once the run ends, also when the setup failed half-way. */
const cleanups: (() => unknown)[] = [];

try {
  // ---- relay, push service, gateway (loopback) ----

  const relay = new TestRelay();
  await relay.start();
  cleanups.push(() => relay.stop());
  const relay9a = new RegisteringRelay();
  relay9a.nip11 = { name: "a relay that calls", supported_nips: [1, 11, "9a"] };
  await relay9a.start();
  cleanups.push(() => relay9a.stop());
  const calling = new CallingRelay(relay9a.url, (callback) => callback);
  relay9a.calling = calling;
  const pushService = new PushService();
  await pushService.start();
  cleanups.push(() => pushService.stop());
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "nostr-push-smoke-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gatewayKey = generateSecretKey();
  relay.privilegedReaders.add(getPublicKey(gatewayKey));
  const gatewayPort = await freePort();
  const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
  const gateway = new Gateway(
    makeConfig({
      origin: gatewayOrigin,
      listenHost: "127.0.0.1",
      port: gatewayPort,
      secretKey: gatewayKey,
      vapid: { ...(await generateVapidKeys()), subject: "mailto:smoke@example.com" },
      attachedRelays: [relay.url],
      acceptNip9a: true,
      pushOrigins: [{ origin: pushService.origin }],
      dbPath: join(dir, "gateway.sqlite"),
      allowInsecureEndpoints: true,
      allowPrivateRelays: true,
      // The read policy is injected below, not `mayRead`.
      dm: true,
      logLevel: "warn",
      timing: { burstLimit: 100, probeIntervalSeconds: 1, senderPollMs: 20 },
      reqPlanning: { batchWindowMs: 0 },
    }),
    {
      logger: createLogger({ level: "warn", sink: (l) => gatewayLogs.push(l) }),
      policy: functionPolicy(relayPolicy),
    },
  );
  await gateway.start();
  cleanups.push(() => gateway.stop());

  /** The gateway's subscriptions of `pubkey` that are not gone. */
  const liveSubs = (pubkey: string) =>
    gateway.store.listByPubkey(pubkey).filter((s) => s.status !== "gone");

  // ---- the browser's one push subscription (stub, shared by all tabs like the real one) ----

  let browserSub:
    | { device: string; endpoint: string; key: string; keys: { p256dh: string; auth: string } }
    | undefined;
  let devices = 0;

  const stubRoute = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const json = (status: number, body?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (req.method === "GET") {
      return browserSub ? json(200, browserSub) : json(404);
    }
    if (req.method === "DELETE") {
      if (browserSub) {
        pushService.devices.delete(browserSub.device);
        browserSub = undefined;
      }
      return json(200);
    }
    let text = "";
    for await (const c of req) {
      text += c;
    }
    const { key } = JSON.parse(text) as { key: string };
    if (browserSub && browserSub.key !== key) {
      return json(409); // As a browser: another key needs an unsubscribe first.
    }
    if (!browserSub) {
      const device = await pushService.device(`browser-${++devices}`);
      browserSub = { device: device.id, endpoint: device.endpoint, key, keys: device.keys };
    }
    return json(200, browserSub);
  };

  const STUB = `(() => {
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
  const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const url = "/stub/subscription";
  const wrap = (j) => ({
    endpoint: j.endpoint,
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: dec(j.key) },
    getKey: (name) => dec(j.keys[name]),
    toJSON: () => ({ endpoint: j.endpoint, expirationTime: null, keys: j.keys }),
    unsubscribe: async () => (await fetch(url, { method: "DELETE" })).ok,
  });
  PushManager.prototype.getSubscription = async function () {
    const r = await fetch(url);
    return r.status === 200 ? wrap(await r.json()) : null;
  };
  PushManager.prototype.subscribe = async function (opts) {
    const k = opts.applicationServerKey;
    const key = typeof k === "string" ? k : enc(ArrayBuffer.isView(k) ? k.slice().buffer : k);
    const r = await fetch(url, { method: "POST", body: JSON.stringify({ key }) });
    if (!r.ok) throw new DOMException("subscribed with another key", "InvalidStateError");
    return wrap(await r.json());
  };
})();`;

  // ---- the app's origin ----

  const swBuild = here("../packages/sw/dist/nostr-push-sw.js");
  let swIife: string;
  try {
    swIife = readFileSync(swBuild, "utf8");
  } catch {
    throw new Error("packages/sw/dist/nostr-push-sw.js is missing: run `pnpm build` first");
  }
  const bundled = async (entry: string): Promise<string> => {
    const out = await build({
      entryPoints: [here(entry)],
      bundle: true,
      format: "esm",
      target: "es2022",
      conditions: ["@nostr-push/source"],
      write: false,
      logLevel: "warning",
    });
    return out.outputFiles[0]?.text ?? "";
  };
  const FILES: Record<string, [string, string]> = {
    "/": [
      "text/html",
      '<!doctype html><meta charset="utf-8"><title>nostr-push smoke</title>' +
        '<button id="enable">Turn on notifications</button><script type="module" src="/app.js"></script>',
    ],
    "/app.js": ["text/javascript", await bundled("page.ts")],
    "/nip9a": [
      "text/html",
      '<!doctype html><meta charset="utf-8"><title>nostr-push smoke (NIP-9A)</title>' +
        '<script type="module" src="/nip9a.js"></script>',
    ],
    "/nip9a.js": ["text/javascript", await bundled("nip9a.ts")],
    "/sw.js": ["text/javascript", readFileSync(here("sw.js"), "utf8")],
    "/nostr-push-sw.js": ["text/javascript", swIife],
  };
  const site = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/stub/subscription") {
      stubRoute(req, res).catch(() => res.writeHead(500).end());
      return;
    }
    const file = FILES[path];
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": file[0], "Cache-Control": "no-store" });
    res.end(file[1]);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  cleanups.push(async () => {
    site.closeAllConnections();
    await new Promise((r) => site.close(r));
  });
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;

  // ---- browser ----

  const accountKeys = [generateSecretKey(), generateSecretKey()];
  const [A, B] = accountKeys.map((sk) => getPublicKey(sk)) as [string, string];
  const author = generateSecretKey();

  // The full Chromium in new headless mode: the headless shell denies notifications. Without a
  // session bus it keeps notifications to itself instead of handing them to the desktop's
  // notification daemon (which may close them).
  const browser = await chromium.launch({
    channel: "chromium",
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" },
  });
  cleanups.push(() => browser.close());
  const context: BrowserContext = await browser.newContext();
  await context.grantPermissions(["notifications"], { origin });
  await context.addInitScript(STUB);
  await context.addInitScript(
    (cfg) => {
      (globalThis as unknown as { __smoke: unknown }).__smoke = cfg;
    },
    {
      gateway: gatewayOrigin,
      relay: relay.url,
      relay9a: relay9a.url,
      keys: accountKeys.map((k) => bytesToHex(k)),
    },
  );
  const pageErrors: string[] = [];
  context.on("weberror", (e) => pageErrors.push(String(e.error())));
  /** Paths of the pages' POST requests to the gateway. */
  const gatewayPosts: string[] = [];
  context.on("request", (r) => {
    if (r.method() === "POST" && r.url().startsWith(`${gatewayOrigin}/`)) {
      gatewayPosts.push(new URL(r.url()).pathname);
    }
  });

  const open = async (path = "/"): Promise<Page> => {
    const page = await context.newPage();
    await page.goto(origin + path);
    await page.waitForFunction(() => window.smoke !== undefined);
    return page;
  };

  const tabA = await open();
  cleanups.push(async () => {
    pageLogs = await tabA.evaluate(() => window.smoke.logs).catch(() => []);
  });
  await tabA.evaluate(() => window.smoke.registration.then(() => navigator.serviceWorker.ready));

  // Push delivery: every payload the push service decrypted goes to the worker (stub, see top).
  const cdp = await context.newCDPSession(tabA);
  let registrationId: string | undefined;
  cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
    for (const r of e.registrations) {
      if (r.scopeURL === `${origin}/` && !r.isDeleted) {
        registrationId = r.registrationId;
      }
    }
  });
  await cdp.send("ServiceWorker.enable");
  await waitFor(() => registrationId, "the worker registration");
  const toWorker: Record<string, unknown>[] = [];
  let forwarded = 0;
  let forwarding = Promise.resolve();
  const forwarder = setInterval(() => {
    forwarding = forwarding.then(async () => {
      while (forwarded < pushService.deliveries.length) {
        const d = pushService.deliveries[forwarded++];
        if (!d || !registrationId) {
          continue;
        }
        await cdp.send("ServiceWorker.deliverPushMessage", {
          origin,
          registrationId,
          data: JSON.stringify(d.payload),
        });
        toWorker.push(d.payload);
      }
    });
  }, 50);
  cleanups.push(async () => {
    clearInterval(forwarder);
    await forwarding.catch(() => undefined);
  });

  const tabB = await open();

  // ---- helpers ----

  const state = (page: Page) =>
    page.evaluate(() => {
      const s = window.smoke.push.state;
      return {
        status: s.status,
        account: s.account,
        categories: s.desired?.categories,
        applied: s.applied ? { categories: s.applied.categories, status: s.applied.status } : null,
        otherAccounts: s.otherAccounts,
        busy: s.busy,
        lastOutcome: s.lastOutcome ? `${s.lastOutcome.reason} ${s.lastOutcome.detail ?? ""}` : null,
      };
    });
  const until = (page: Page, want: { status: string; account?: string; categories?: string[] }) =>
    page.waitForFunction(
      (w) => {
        const s = window.smoke.push.state;
        return (
          s.busy === null &&
          s.status === w.status &&
          (w.account === undefined || s.account === w.account) &&
          (w.categories === undefined ||
            JSON.stringify(s.desired?.categories) === JSON.stringify(w.categories))
        );
      },
      want,
      { timeout: TIMEOUT },
    );
  const setAccount = (page: Page, account: string | null) =>
    page.evaluate((a) => window.smoke.setAccount(a), account);
  const clicksOf = (page: Page) => page.evaluate(() => [...window.smoke.clicks]);
  const syncsOf = (page: Page) => page.evaluate(() => [...window.smoke.syncs]);
  const persisted = (page: Page) =>
    page.evaluate((key) => window.smoke.store.getValue<Record<string, unknown>>(key), STATE_KEY);

  /** Waits until the gateway's relay REQs carry `pubkey` and it is caught up. */
  const watching = async (pubkey: string) => {
    await waitFor(
      () =>
        relay.reqs.some((r) =>
          r.filters.some((f) => ((f["#p"] as string[] | undefined) ?? []).includes(pubkey)),
        ) && gateway.health().ok,
      "the gateway watching the account",
    );
    await sleep(300);
  };

  /** A public mention of `to`, published on the relay; resolves once the worker showed it. */
  const mention = async (to: string): Promise<{ event: NostrEvent; tag: string; tap: string }> => {
    const event = finalizeEvent(
      { kind: 1, created_at: unixNow(), tags: [["p", to]], content: "smoke mention" },
      author,
    );
    relay.publish(event);
    await waitFor(() => toWorker.some((p) => p.id === event.id), "the push for the event");
    const shown = await waitFor(async () => {
      const r = (await tabA.evaluate(() =>
        window.smoke.askWorker({ type: "smoke:notifications" }),
      )) as { list: { tag: string; data: { nostrPush?: { id?: string; tap?: string } } }[] };
      return r.list.find((n) => n.data?.nostrPush?.id === event.id);
    }, "the notification");
    return { event, tag: shown.tag, tap: shown.data.nostrPush?.tap ?? "" };
  };
  const click = async (tag: string) => {
    const r = (await tabA.evaluate(
      (t) => window.smoke.askWorker({ type: "smoke:click", tag: t }),
      tag,
    )) as {
      clicked: boolean;
    };
    assert.equal(r.clicked, true, "the worker found the notification");
  };
  /** Every click the open pages saw for `eventId` (or for no event), after a quiet period. */
  const clicksFor = async (pages: Page[], account: string, settleMs = 1500) => {
    const all = async () => (await Promise.all(pages.map(clicksOf))).flat();
    await waitFor(async () => (await all()).some((c) => c.account === account), "a click");
    await sleep(settleMs);
    return all();
  };
  const takeClicks = (pages: Page[]) =>
    Promise.all(pages.map((p) => p.evaluate(() => window.smoke.clicks.splice(0))));

  // ---- checks ----

  const check = async (name: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - t0 });
      say(`PASS ${name} (${Date.now() - t0} ms)`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      results.push({ name, ok: false, ms: Date.now() - t0, error });
      say(`FAIL ${name} (${Date.now() - t0} ms): ${error}`);
    }
  };

  t0 = Date.now();
  await check("browser-apis-real", async () => {
    const facts = await tabA.evaluate(async () => ({
      permission: Notification.permission,
      locks: typeof navigator.locks?.request,
      channel: typeof BroadcastChannel,
      indexedDb: typeof indexedDB,
      worker: (await navigator.serviceWorker.ready).active?.scriptURL,
    }));
    assert.deepEqual(facts, {
      permission: "granted",
      locks: "function",
      channel: "function",
      indexedDb: "object",
      worker: `${origin}/sw.js`,
    });
  });

  await check("enable-on-in-both-tabs", async () => {
    await setAccount(tabA, A);
    await until(tabA, { status: "off", account: A });
    await until(tabB, { status: "off", account: A });
    await tabA.evaluate(() => window.smoke.setEnableInput({ categories: ["reply", "mention"] }));
    await tabA.click("#enable");
    await tabA.waitForFunction(() => window.smoke.enables.length === 1);
    const [out] = await tabA.evaluate(() => window.smoke.enables.map((o) => o.ok));
    assert.equal(out, true, "enable ok");
    await until(tabA, { status: "on", account: A, categories: ["reply", "mention"] });
    await until(tabB, { status: "on", account: A, categories: ["reply", "mention"] });
    // The gateway's activation push went through the worker, which activated it.
    await waitFor(() => liveSubs(A)[0]?.status === "active", "the subscription active");
    assert.equal(liveSubs(A).length, 1);
    assert.equal(liveSubs(A)[0]?.endpoint, browserSub?.endpoint);
  });

  await check("set-categories-seen-in-other-tab", async () => {
    const out = await tabA.evaluate(
      async () => (await window.smoke.push.setCategories(["mention"])).ok,
    );
    assert.equal(out, true);
    await until(tabB, { status: "on", account: A, categories: ["mention"] });
    assert.deepEqual(liveSubs(A)[0]?.preferences.categories, ["mention"]);
  });

  await check("gateway-push-reaches-worker", async () => {
    await watching(A);
    const { event, tap } = await mention(A);
    const payload = toWorker.find((p) => p.id === event.id);
    assert.equal(payload?.to, A);
    assert.equal(payload?.category, "mention");
    assert.ok(tap, "the worker stored a cold-tap record");
  });

  await check("warm-tap-verified-once", async () => {
    await takeClicks([tabA, tabB]);
    const { event, tag } = await mention(A);
    await click(tag);
    const clicks = await clicksFor([tabA, tabB], A);
    assert.equal(clicks.length, 1, JSON.stringify(clicks));
    assert.deepEqual(clicks[0], {
      source: "warm",
      type: "event",
      account: A,
      forActiveAccount: true,
      verified: true,
      eventId: event.id,
      target: event.id,
    });
  });

  /** What the second tab of a cold tap gets: the record was taken by the first. */
  const taken = {
    source: "cold",
    type: "generic",
    account: null,
    forActiveAccount: false,
    verified: false,
    failure: "noRecord",
  };

  await check("cold-tap-verified-once-in-two-tabs", async () => {
    await takeClicks([tabA, tabB]);
    const { event, tap } = await mention(A);
    const cold = await Promise.all([
      open(`/#nostr-push-tap=${tap}`),
      open(`/#nostr-push-tap=${tap}`),
    ]);
    try {
      // The tap is delivered once: the other tab finds no record (taken) and gets the
      // generic click every cold tap without a record gets.
      const clicks = await clicksFor([tabA, tabB, ...cold], A);
      assert.deepEqual(
        clicks.filter((c) => c.account !== null),
        [
          {
            source: "cold",
            type: "event",
            account: A,
            forActiveAccount: true,
            verified: true,
            eventId: event.id,
            target: event.id,
          },
        ],
      );
      assert.deepEqual(
        clicks.filter((c) => c.account === null),
        [taken],
      );
      for (const page of cold) {
        assert.equal(new URL(page.url()).hash, "", "the fragment is cleared");
      }
    } finally {
      await Promise.all(cold.map((p) => p.close()));
    }
  });

  /** A push for an event the relay no longer serves: generic click + sync. */
  const unserved = async () => {
    const shown = await mention(A);
    relay.events.splice(relay.events.indexOf(shown.event), 1);
    return shown;
  };
  const generic = (source: string) => ({
    source,
    type: "event",
    account: A,
    forActiveAccount: true,
    verified: false,
    failure: "notFound",
  });

  await check("warm-tap-not-served-generic-and-sync", async () => {
    await takeClicks([tabA, tabB]);
    const syncs = (await syncsOf(tabA)).length + (await syncsOf(tabB)).length;
    const { tag } = await unserved();
    await click(tag);
    const clicks = await clicksFor([tabA, tabB], A);
    assert.deepEqual(clicks, [generic("warm")]);
    assert.equal((await syncsOf(tabA)).length + (await syncsOf(tabB)).length, syncs + 1);
  });

  await check("cold-tap-not-served-generic-and-sync-once", async () => {
    await takeClicks([tabA, tabB]);
    const { tap } = await unserved();
    const cold = await Promise.all([
      open(`/#nostr-push-tap=${tap}`),
      open(`/#nostr-push-tap=${tap}`),
    ]);
    try {
      const clicks = await clicksFor([tabA, tabB, ...cold], A);
      assert.deepEqual(
        clicks.filter((c) => c.account !== null),
        [generic("cold")],
      );
      assert.deepEqual(
        clicks.filter((c) => c.account === null),
        [taken],
      );
      const syncs = (await Promise.all(cold.map(syncsOf))).flat();
      assert.deepEqual(syncs, [A]);
    } finally {
      await Promise.all(cold.map((p) => p.close()));
    }
  });

  await check("concurrent-enable-in-two-tabs-one-subscription", async () => {
    await setAccount(tabA, B);
    await until(tabA, { status: "off", account: B });
    await until(tabB, { status: "off", account: B });
    for (const page of [tabA, tabB]) {
      await page.evaluate(() => {
        window.smoke.enables.splice(0);
        window.smoke.setEnableInput({ categories: ["reply"] });
      });
    }
    // The create request is held for 1 s, so both tabs are inside their enable at the same
    // time: without the Web Lock the second one would also create, every run.
    const holdCreate = async (route: Route) => {
      if (route.request().method() === "POST") {
        await sleep(1000);
      }
      await route.continue();
    };
    const createUrl = `${gatewayOrigin}/v1/subscriptions`;
    await context.route(createUrl, holdCreate);
    const posts = gatewayPosts.length;
    try {
      await Promise.all([tabA.click("#enable"), tabB.click("#enable")]);
      for (const page of [tabA, tabB]) {
        await page.waitForFunction(() => window.smoke.enables.length === 1, undefined, {
          timeout: TIMEOUT,
        });
        assert.deepEqual(await page.evaluate(() => window.smoke.enables.map((o) => o.ok)), [true]);
        await until(page, { status: "on", account: B, categories: ["reply"] });
      }
    } finally {
      await context.unroute(createUrl, holdCreate);
    }
    // The Web Lock: the second tab finds the registration made and creates nothing. (Without
    // the lock both tabs create; the gateway may still end with one subscription.)
    assert.deepEqual(
      gatewayPosts.slice(posts).filter((p) => p === "/v1/subscriptions"),
      ["/v1/subscriptions"],
      "one create request",
    );
    assert.equal(liveSubs(B).length, 1, "one gateway subscription");
    // One browser subscription for both accounts.
    assert.equal(liveSubs(B)[0]?.endpoint, liveSubs(A)[0]?.endpoint);
  });

  await check("account-switch-keeps-records-per-account", async () => {
    // On B: A's registration is another account's; a tap for A is not for the active account.
    assert.deepEqual((await state(tabA)).otherAccounts, [A]);
    const stored = (await persisted(tabA)) as {
      accounts: Record<string, { enabled: boolean; desired?: { categories: string[] } }>;
    };
    assert.deepEqual(stored.accounts[A]?.desired?.categories, ["mention"]);
    assert.deepEqual(stored.accounts[B]?.desired?.categories, ["reply"]);
    await takeClicks([tabA, tabB]);
    const { tag } = await mention(A);
    await click(tag);
    const clicks = await clicksFor([tabA, tabB], A, 300);
    assert.deepEqual(clicks, [
      {
        source: "warm",
        type: "event",
        account: A,
        forActiveAccount: false,
        verified: false,
        failure: "otherAccount",
      },
    ]);
    // And back to A: its own choice, B's stays.
    await setAccount(tabA, A);
    for (const page of [tabA, tabB]) {
      await until(page, { status: "on", account: A, categories: ["mention"] });
      assert.deepEqual((await state(page)).otherAccounts, [B]);
    }
  });

  await check("reload-restores-state-from-indexeddb", async () => {
    await tabB.reload();
    await tabB.waitForFunction(() => window.smoke !== undefined);
    await until(tabB, { status: "on", account: A, categories: ["mention"] });
    assert.deepEqual((await state(tabB)).otherAccounts, [B]);
  });

  await check("bootstrap-from-routing-records", async () => {
    // As after an upgrade from L1 code: routing records, no manager state yet.
    await tabB.close();
    await tabA.evaluate((key) => window.smoke.store.deleteValue(key), STATE_KEY);
    assert.equal(await persisted(tabA), undefined);
    await tabA.reload();
    await tabA.waitForFunction(() => window.smoke !== undefined);
    await until(tabA, { status: "on", account: A, categories: ["mention"] });
    assert.deepEqual((await state(tabA)).otherAccounts, [B]);
    assert.notEqual(await persisted(tabA), undefined, "the state is written again");
  });

  await check("disable-removes-gateway-subscription", async () => {
    const second = await open();
    try {
      await until(second, { status: "on", account: A });
      const out = await tabA.evaluate(async () => (await window.smoke.push.disable()).ok);
      assert.equal(out, true);
      await until(tabA, { status: "off", account: A });
      await until(second, { status: "off", account: A });
      assert.equal(liveSubs(A).length, 0, "A's subscription is gone at the gateway");
      assert.ok(browserSub, "B's registration keeps the browser subscription");
      await setAccount(tabA, B);
      await until(tabA, { status: "on", account: B });
      assert.equal(await tabA.evaluate(async () => (await window.smoke.push.disable()).ok), true);
      await until(second, { status: "off", account: B });
      assert.equal(liveSubs(B).length, 0);
      assert.equal(browserSub, undefined, "the browser subscription is gone");
    } finally {
      await second.close();
    }
  });

  await check("relay-calls-the-gateway-nip9a", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/nip9a`);
      await page.waitForFunction(() => window.smoke9a !== undefined);
      const connected = await page.evaluate(async (account) => {
        const { push, asks } = window.smoke9a;
        await push.start();
        await push.setAccount(account);
        const enabled = await push.enable({ categories: ["mention"] });
        const relays = await push.connectRelays();
        return { enabled: enabled.ok, relays, asks, nip9a: push.state.nip9a };
      }, A);
      assert.equal(connected.enabled, true);
      assert.deepEqual(connected.relays, {
        ok: true,
        value: { done: [relay9a.url], missing: [] },
      });
      assert.deepEqual(connected.asks, [
        { signatures: 3, relays: [relay9a.url], reason: "connect" },
      ]);
      assert.equal(connected.nip9a?.status, "on");

      // The gateway is no reader of this relay: only the relay's call can bring the event.
      const mentions = (content: string) =>
        finalizeEvent({ kind: 1, created_at: unixNow(), tags: [["p", A]], content }, author);
      const event = mentions("smoke, called");
      relay9a.store(event);
      await calling.publish(event);
      assert.deepEqual(calling.answers, [200]);
      const payload = await waitFor(
        () => toWorker.find((p) => p.id === event.id),
        "the push for the call",
      );
      // The gateway asked the relay whether everybody can read it, as the registration allows.
      assert.equal(payload.from, getPublicKey(author));
      await waitFor(async () => {
        const r = (await tabA.evaluate(() =>
          window.smoke.askWorker({ type: "smoke:notifications" }),
        )) as { list: { data: { nostrPush?: { id?: string } } }[] };
        return r.list.some((n) => n.data?.nostrPush?.id === event.id);
      }, "the notification of the call");

      // The end publishes nothing: the next call is answered with 404 and the relay forgets.
      assert.equal(await page.evaluate(async () => (await window.smoke9a.push.disable()).ok), true);
      await calling.publish(mentions("smoke, too late"));
      assert.deepEqual(calling.answers, [200, 404]);
      assert.equal(calling.registrations.size, 0);
      assert.deepEqual(await page.evaluate(() => window.smoke9a.published), [relay9a.url]);
    } finally {
      await page.close();
    }
  });

  await check("no-page-errors", async () => {
    assert.deepEqual(pageErrors, []);
  });
} finally {
  for (const undo of cleanups.reverse()) {
    try {
      await undo();
    } catch {
      // Best effort: the rest still runs.
    }
  }
}

const failed = results.filter((r) => !r.ok);
say(`\n${results.length - failed.length}/${results.length} checks passed in ${Date.now() - t0} ms`);
if (failed.length > 0) {
  for (const l of pageLogs.slice(-30)) {
    say(`page: ${l}`);
  }
  for (const l of gatewayLogs.slice(-20)) {
    say(`gateway: ${l}`);
  }
  process.exitCode = 1;
}
