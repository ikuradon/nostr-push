/**
 * Relay dial URL (`RELAY_DIAL_URLS`): the socket goes to the dial URL while the relay's
 * canonical URL stays its identity (AUTH `relay` tag, Host, checkpoints, payloads,
 * diagnostics, metrics, logs). The exception is for operator configuration only: push
 * endpoints and relays without a dial URL keep the private-address policy.
 */
import { finalizeEvent, generateSecretKey, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, makeConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import { checkedLookup, checkUrl, dialLookup, EndpointRefused, type LookupFn } from "../src/net.ts";
import {
  checkDialUrl,
  RelayConnection,
  RelayRefused,
  withheldReason,
} from "../src/relay/connection.ts";
import { createHarness, type Harness, sleep, waitFor } from "./support/harness.ts";

const CANONICAL = "wss://relay.example.com/";
const A = TEST_PUBKEYS.alice;

describe("dial URL: gateway against a relay that checks its service URL", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
    h.relay.serviceUrl = CANONICAL;
  });
  afterEach(async () => {
    await h.close();
  });

  it("dials the dial URL, authenticates and keys everything by the canonical URL", async () => {
    await h.start({
      attachedRelays: [CANONICAL],
      relayDialUrls: { [CANONICAL]: h.relay.url },
      // The dial URL is a private ws: address: no blanket relay exception is needed.
      allowPrivateRelays: false,
    });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(TEST_SECRET_KEYS.alice, dev, {
      preferences: { categories: ["dm", "reply"] },
    });
    await h.ready();
    expect(h.relay.connections).toBeGreaterThanOrEqual(2);
    // The upgrade request names the relay's public host.
    expect(new Set(h.relay.hosts)).toEqual(new Set(["relay.example.com"]));

    // A DM is served only after an AUTH whose `relay` tag is the canonical URL.
    const wrap = finalizeEvent(
      { kind: 1059, created_at: unixNow() - 3600, tags: [["p", A]], content: "opaque" },
      generateSecretKey(),
    );
    h.relay.publish(wrap);
    const p = await waitFor(() => h.push.for("alice")[0]);
    expect(p).toMatchObject({ id: wrap.id, relay: CANONICAL, category: "dm" });

    const store = h.gateway.store;
    await waitFor(() => store.getCheckpoint(sub.id, CANONICAL, "dm", "priv") !== undefined);
    expect(store.getCheckpoint(sub.id, h.relay.url, "dm", "priv")).toBeUndefined();
    expect(store.getCheckpoint(sub.id, h.relay.url, "public", "anon")).toBeUndefined();

    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body).toMatchObject({ relays: [{ url: CANONICAL, sources: ["attached"] }] });
    const meta = h.gateway.metadata();
    expect(meta.attached_relays).toEqual([CANONICAL]);

    const base = `http://127.0.0.1:${h.gateway.port}`;
    const health = await (await fetch(`${base}/healthz`)).text();
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain(`relay="${CANONICAL}"`);
    // The dial URL appears nowhere a reader of logs, health or metrics would see it.
    const dialHostPort = `127.0.0.1:${h.relay.port}`;
    for (const text of [health, metrics, JSON.stringify(diag.body), ...h.logs]) {
      expect(text).not.toContain(dialHostPort);
    }
  });

  it("keeps the canonical path and query in the upgrade request", async () => {
    const canonical = "wss://relay.example.com/service?mode=public";
    h.relay.serviceUrl = canonical;
    await h.start({
      attachedRelays: [canonical],
      relayDialUrls: { [canonical]: h.relay.url.replace(/\/$/, "") },
      allowPrivateRelays: false,
    });
    const dev = await h.push.device("alice");
    await h.subscribe(TEST_SECRET_KEYS.alice, dev, { preferences: { categories: ["dm"] } });
    await h.ready();
    expect(new Set(h.relay.paths)).toEqual(new Set(["/service?mode=public"]));
    expect(h.gateway.watchers[0]?.priv.state).toBe("authenticated");
  });

  it("withholds a dialed relay's free-form refusal text from logs and diagnostics", async () => {
    const leak = `blocked: expected ${h.relay.url} from 127.0.0.1`;
    h.relay.authRefusal = `auth-required: wrong relay tag, expected ${h.relay.url}`;
    h.relay.rejectAuth = true;
    await h.start({
      attachedRelays: [CANONICAL],
      relayDialUrls: { [CANONICAL]: h.relay.url },
      allowPrivateRelays: false,
    });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(TEST_SECRET_KEYS.alice, dev, {
      preferences: { categories: ["dm", "reply"] },
    });
    const w = h.gateway.watchers[0];
    await waitFor(() => w?.priv.state === "auth-failed");
    expect(w?.priv.authMessage).toBe("auth-required: relay message withheld");
    await waitFor(() => h.relay.closeSubs("", leak) > 0);
    await sleep(200);
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    const text = JSON.stringify(diag.body);
    expect(text).toContain("relay message withheld");
    for (const t of [text, ...h.logs]) {
      expect(t).not.toContain("127.0.0.1");
      expect(t).not.toContain("expected");
    }
  });

  it("control: an AUTH naming the socket URL instead of the service URL is refused", async () => {
    // Dialing the relay by its own socket URL signs that URL into AUTH: the relay refuses it.
    await h.start();
    const dev = await h.push.device("alice");
    await h.subscribe(TEST_SECRET_KEYS.alice, dev, { preferences: { categories: ["dm"] } });
    await waitFor(() => h.relay.auths > 0);
    await sleep(200);
    expect(h.gateway.watchers[0]?.priv.state).toBe("auth-failed");
    // Without a dial URL the relay's own refusal text is kept unchanged.
    expect(h.gateway.watchers[0]?.priv.authMessage).toBe("auth-required: bad auth");
  });
});

describe("dial URL: connection policy", () => {
  const logger = createLogger({ level: "error", sink: () => {} });
  const handlers = {
    onOpen() {},
    onReady() {},
    onAuthFailed() {},
    onEvent() {},
    onEose() {},
    onClosed() {},
    onDisconnect() {},
  };

  it("a relay without a dial URL on a private address is still refused", async () => {
    const c = new RelayConnection(
      { url: "ws://127.0.0.1:1/", logger, label: "anon", allowPrivate: false },
      handlers,
    );
    c.start();
    await waitFor(() => c.refused !== null);
    c.stop();
    expect(c.refused).toMatch(/wss:/);
    const d = new RelayConnection(
      { url: "wss://127.0.0.1:1/", logger, label: "anon", allowPrivate: false },
      handlers,
    );
    d.start();
    await waitFor(() => d.refused !== null);
    d.stop();
    expect(d.refused).toBe("private relay address");
  });

  it("keeps only the NIP-01 prefix of withheld relay text", () => {
    expect(withheldReason("auth-required: expected wss://10.0.0.5")).toBe(
      "auth-required: relay message withheld",
    );
    expect(withheldReason("restricted: no")).toBe("restricted: relay message withheld");
    expect(withheldReason("relay-internal: oops")).toBe("relay message withheld");
    expect(withheldReason("ws://10.0.0.5: down")).toBe("relay message withheld");
  });

  it("checks dial URLs: ws or wss, no userinfo, ws only to private IP literals", () => {
    expect(() => checkDialUrl("ws://10.0.0.5:7777/socket")).toThrow(/no path or query/);
    expect(() => checkDialUrl("ws://10.0.0.5:7777/?x=1")).toThrow(/no path or query/);
    expect(() => checkDialUrl("ws://10.0.0.5:7777#")).toThrow(/fragment/);
    expect(checkDialUrl("ws://10.0.0.5:7777/").protocol).toBe("ws:");
    expect(checkDialUrl("ws://[fd00::5]:7777").protocol).toBe("ws:");
    expect(checkDialUrl("ws://relay-internal:7777").protocol).toBe("ws:");
    expect(checkDialUrl("wss://relay.internal.example/").protocol).toBe("wss:");
    expect(checkDialUrl("wss://192.0.2.10/").protocol).toBe("wss:");
    expect(() => checkDialUrl("ws://93.184.216.34/")).toThrow(RelayRefused);
    // Translation and tunnel prefixes are "not public" but not internal: no plain ws: there.
    expect(() => checkDialUrl("ws://[64:ff9b::5db8:d822]/")).toThrow(RelayRefused);
    expect(() => checkDialUrl("ws://[2002:5db8:d822::1]/")).toThrow(RelayRefused);
    expect(() => checkDialUrl("ws://100.64.0.1/")).toThrow(RelayRefused);
    expect(checkDialUrl("ws://[::ffff:192.168.1.5]/").protocol).toBe("ws:");
    expect(() => checkDialUrl("https://10.0.0.5/")).toThrow(/ws: or wss:/);
    expect(() => checkDialUrl("ws://u:p@10.0.0.5/")).toThrow(/userinfo/);
    expect(() => checkDialUrl("ws://10.0.0.5/#x")).toThrow(/fragment/);
    expect(() => checkDialUrl("not a url")).toThrow(/invalid dial URL/);
  });

  const resolve = (fn: LookupFn, host: string) =>
    new Promise<string>((ok, fail) =>
      fn(host, {}, (err, address) => (err ? fail(err) : ok(String(address)))),
    );

  it("a ws: dial URL resolves only to private addresses; public lookups stay strict", async () => {
    expect(await resolve(dialLookup(true), "127.0.0.1")).toBe("127.0.0.1");
    await expect(resolve(dialLookup(true), "93.184.216.34")).rejects.toThrow(/no private address/);
    await expect(resolve(dialLookup(true), "64:ff9b::5db8:d822")).rejects.toThrow(/no private/);
    expect(await resolve(dialLookup(false), "127.0.0.1")).toBe("127.0.0.1");
    expect(await resolve(dialLookup(false), "93.184.216.34")).toBe("93.184.216.34");
    await expect(resolve(checkedLookup(false), "127.0.0.1")).rejects.toThrow(EndpointRefused);
  });
});

describe("dial URL: configuration", async () => {
  const vapid = await generateVapidKeys();
  const base = {
    origin: "https://push.example.com",
    secretKey: TEST_SECRET_KEYS.gateway,
    vapid: { ...vapid, subject: "mailto:admin@example.com" },
    attachedRelays: ["wss://relay.example.com"],
  };
  const env = {
    GATEWAY_ORIGIN: "https://push.example.com",
    GATEWAY_SECRET_KEY: Buffer.from(TEST_SECRET_KEYS.gateway).toString("hex"),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:admin@example.com",
    ATTACHED_RELAYS: "wss://relay.example.com",
    LOG_SALT: "x".repeat(32),
  };

  it("parses RELAY_DIAL_URLS keyed by the normalized canonical URL", () => {
    expect(loadConfig(env).relayDialUrls).toEqual({});
    const c = loadConfig({
      ...env,
      RELAY_DIAL_URLS: JSON.stringify({ "WSS://Relay.Example.com": "ws://relay-internal:7777" }),
    });
    expect(c.relayDialUrls).toEqual({ [CANONICAL]: "ws://relay-internal:7777" });
    expect(c.attachedRelays).toEqual([CANONICAL]);
    // The dial exception does not extend to the general relay policy.
    expect(c.allowPrivateRelays).toBe(false);
  });

  it("rejects invalid dial configuration without echoing the dial URL", () => {
    expect(() => loadConfig({ ...env, RELAY_DIAL_URLS: "ws://10.0.0.5" })).toThrow(/JSON object/);
    expect(() => loadConfig({ ...env, RELAY_DIAL_URLS: "[]" })).toThrow(/JSON object/);
    const bad = (relayDialUrls: Record<string, string>) => () =>
      makeConfig({ ...base, relayDialUrls });
    expect(bad({ "wss://other.example.com": "ws://10.0.0.5" })).toThrow(/not one of/);
    // A reversed entry must not echo the dial URL.
    expect(bad({ "ws://10.0.0.5:7777": CANONICAL })).toThrow(/not one of/);
    expect(bad({ "ws://10.0.0.5:7777": CANONICAL })).not.toThrow(/10\.0\.0\.5/);
    expect(bad({ [CANONICAL]: "ws://93.184.216.34" })).toThrow(/private address/);
    expect(bad({ [CANONICAL]: "ws://93.184.216.34" })).not.toThrow(/93\.184/);
    expect(bad({ [CANONICAL]: "http://10.0.0.5" })).toThrow(/ws: or wss:/);
    expect(bad({ [CANONICAL]: "ws://u:secret@10.0.0.5" })).toThrow(/userinfo/);
    expect(bad({ [CANONICAL]: 5 as unknown as string })).toThrow(/must be a string/);
    expect(() =>
      makeConfig({
        ...base,
        attachedRelays: ["ws://relay.example.com"],
        relayDialUrls: { "ws://relay.example.com": "ws://10.0.0.5" },
      }),
    ).toThrow(/must be wss:/);
  });

  it("user-supplied push endpoints on private addresses stay refused", () => {
    const c = makeConfig({ ...base, relayDialUrls: { [CANONICAL]: "ws://10.0.0.5:7777" } });
    const policy = { allowInsecure: c.allowInsecureEndpoints };
    expect(() => checkUrl("https://10.0.0.5/push", policy)).toThrow(/private address/);
    expect(() => checkUrl("https://[::1]/push", policy)).toThrow(/private address/);
    expect(checkUrl("https://push.example.org/x", policy).hostname).toBe("push.example.org");
  });
});
