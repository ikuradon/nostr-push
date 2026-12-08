/** Follow-ups of the lumilumi migration (P5 report §5): S1, F1, F3, F4. */

import { createTestPush, FakeGateway, idle, type TestPush } from "@nostr-push/sdk/testing";
import { describe, expect, it } from "vitest";

const SITE = "https://www.example.com";

/** The fake gateway, and `site` answering every request to `SITE`. */
const withSite = (site: (url: string) => Response | Promise<Response>) => {
  const gateway = new FakeGateway();
  const fetch: typeof globalThis.fetch = async (input, init) =>
    String(input).startsWith(SITE) ? site(String(input)) : gateway.fetch(input, init);
  return { gateway, options: { platform: { fetch } } };
};

const started = async (over: Parameters<typeof createTestPush>[0] = {}): Promise<TestPush> => {
  const t = createTestPush(over);
  await t.push.start();
  await t.push.setAccount(t.signer.pubkey);
  await idle(t.push);
  return t;
};

describe("setGateway on an origin that is not a nostr-push gateway (S1)", () => {
  const notAGateway = { ok: false, reason: "refused", action: "none", detail: "notAGateway" };

  it.each([
    ["404", () => new Response("not found", { status: 404 })],
    ["a 2xx HTML page", () => new Response("<!doctype html><title>Hi</title>", { status: 200 })],
    ["2xx JSON without a version", () => Response.json({ hello: "world" })],
    ["2xx JSON null", () => Response.json(null)],
  ])("%s is refused (notAGateway), not needsRepair", async (_, site) => {
    const t = await started(withSite(site));
    expect(await t.push.setGateway(SITE)).toMatchObject(notAGateway);
    expect(t.push.state.lastOutcome).toMatchObject(notAGateway);
    expect(t.push.state.gateway?.origin).toBe(t.gateway.origin);
  });

  it("metadata of the current wire version that cannot be read is notAGateway too", async () => {
    const t = await started(withSite(() => Response.json({ version: "1" })));
    expect(await t.push.setGateway(SITE)).toMatchObject(notAGateway);
  });

  it("another wire version stays gatewayUnsupported", async () => {
    const t = await started(withSite(() => Response.json({ version: 99, api: `${SITE}/v1` })));
    expect(await t.push.setGateway(SITE)).toMatchObject({
      ok: false,
      reason: "gatewayUnsupported",
      action: "none",
    });
  });

  it.each([
    [
      "a network error",
      () => {
        throw new TypeError("network error");
      },
      "network",
    ],
    ["a 503", () => new Response(null, { status: 503 }), undefined],
  ])("%s stays retryLater", async (_, site, detail) => {
    const t = await started(withSite(site));
    const r = await t.push.setGateway(SITE);
    expect(r).toMatchObject({ ok: false, reason: "retryLater", action: "retry" });
    expect(r.ok ? undefined : r.detail).toBe(detail);
  });

  it("a configured gateway that answers 404 at start() is notAGateway in lastOutcome", async () => {
    const t = createTestPush({
      configuredGateway: SITE,
      ...withSite(() => new Response(null, { status: 404 })),
    });
    await t.push.start();
    await idle(t.push);
    expect(t.push.state.gateway).toBeNull();
    expect(t.push.state.lastOutcome).toMatchObject(notAGateway);
  });
});

describe("state.deviceGateway (F1)", () => {
  /** A second tab of `t`'s browser whose gateway requests fail while `down.on`. */
  const secondTab = (t: TestPush, configuredGateway: string | null = null) => {
    const down = { on: true };
    const tab = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
      configuredGateway,
      options: {
        platform: {
          fetch: (input, init) =>
            down.on ? Promise.reject(new TypeError("network error")) : t.gateway.fetch(input, init),
        },
      },
    });
    return { tab, down };
  };

  it("is null without registrations, with or without a loaded gateway", async () => {
    const t = await started();
    expect(t.push.state.gateway?.origin).toBe(t.gateway.origin);
    expect(t.push.state.deviceGateway).toBeNull();
  });

  it("names the device gateway after a failed load; setGateway(deviceGateway) retries", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect(t.push.state.deviceGateway).toBe(t.gateway.origin);

    const { tab, down } = secondTab(t);
    await tab.push.start();
    await tab.push.setAccount(t.signer.pubkey);
    await idle(tab.push);
    expect(tab.push.state).toMatchObject({
      status: "on",
      gateway: null,
      deviceGateway: t.gateway.origin,
      lastOutcome: { reason: "retryLater", detail: "network" },
    });

    down.on = false;
    const origin = tab.push.state.deviceGateway as string;
    expect(await tab.push.setGateway(origin)).toMatchObject({ ok: true });
    expect(tab.push.state.gateway?.origin).toBe(t.gateway.origin);
    expect(tab.push.state.deviceGateway).toBe(t.gateway.origin);
  });

  it("is the device gateway, not the configured one, and stays while signed out", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const { tab } = secondTab(t, "https://elsewhere.example.com");
    await tab.push.start();
    await tab.push.setAccount(null);
    await idle(tab.push);
    expect(tab.push.state.gateway).toBeNull();
    expect(tab.push.state.deviceGateway).toBe(t.gateway.origin);
  });

  it("is null again once the last registration is gone", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    expect((await t.push.disable()).ok).toBe(true);
    expect(t.push.state.deviceGateway).toBeNull();
  });
});

describe("lastOutcome.op (F3)", () => {
  it("names the operation, as the log line does", async () => {
    const lines: string[] = [];
    const site = withSite(() => new Response(null, { status: 404 }));
    const t = await started({
      ...site,
      options: { ...site.options, log: (op, summary) => lines.push(`${op} ${summary}`) },
    });
    const r = await t.push.setGateway(SITE);
    expect(t.push.state.lastOutcome).toBe(r);
    expect(t.push.state.lastOutcome).toMatchObject({ op: "setGateway", detail: "notAGateway" });
    expect(lines).toContain("setGateway refused notAGateway");

    await t.push.setAccount(null);
    expect(await t.push.enable()).toMatchObject({ ok: false });
    expect(t.push.state.lastOutcome?.op).toBe("enable");
  });

  it("tells a failed gateway load at start() from another failure", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    t.gateway.failNext("network", { method: "GET", path: "/.well-known/nostr-push.json" });
    const tab = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      locks: t.locks,
      channels: t.channels,
    });
    await tab.push.start();
    expect(tab.push.state.lastOutcome).toMatchObject({ op: "loadGateway", reason: "retryLater" });
  });

  it("the configured gateway losing to the device's at start() is a loadGateway outcome", async () => {
    const t = await started();
    expect((await t.push.enable({ categories: ["reply"] })).ok).toBe(true);
    const tab = createTestPush({
      gateway: t.gateway,
      store: t.store,
      signer: t.signer,
      pushManager: t.pushManager,
      configuredGateway: "https://elsewhere.example.com",
    });
    await tab.push.start();
    expect(tab.push.state.lastOutcome).toMatchObject({
      op: "loadGateway",
      detail: "gatewayInUse",
    });
  });
});
