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
