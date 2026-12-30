import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApnsRequest, Http2ApnsClient, tokenProviders } from "../src/apns.ts";
import type { ApnsCredentials } from "../src/config.ts";
import { appleKey, MadeUpApple } from "./support/apple.ts";
import { APPLE, DEVICE_TOKEN, NOW } from "./support/bridge.ts";

const productionKey = appleKey("PRODUCTION");
const sandboxKey = appleKey("SANDBOX000");

let t: number;
let production: MadeUpApple;
let sandbox: MadeUpApple;
let client: Http2ApnsClient;

const connect = (keys: ApnsCredentials["keys"], timeoutMs = 2000) =>
  new Http2ApnsClient({
    urls: { production: production.url, sandbox: sandbox.url },
    tokens: tokenProviders({ ...APPLE, keys }, () => t),
    timeoutMs,
  });

const request = (over: Partial<ApnsRequest> = {}, pushType = "alert"): ApnsRequest => ({
  environment: "production",
  deviceToken: DEVICE_TOKEN,
  headers: {
    "apns-push-type": pushType,
    "apns-topic": APPLE.topic,
    "apns-expiration": "0",
    "apns-priority": "5",
  },
  payload: '{"aps":{}}',
  ...over,
});

beforeEach(async () => {
  t = NOW;
  const now = () => t;
  production = new MadeUpApple({ ...APPLE, keys: [productionKey], now });
  sandbox = new MadeUpApple({ ...APPLE, keys: [sandboxKey], now });
  await production.start();
  await sandbox.start();
  client = connect({ production: productionKey, sandbox: sandboxKey });
});

afterEach(async () => {
  client.close();
  await production.stop();
  await sandbox.stop();
});

describe("Http2ApnsClient", () => {
  it("signs for each environment with its own key", async () => {
    expect(await client.send(request())).toMatchObject({ status: 200, apnsId: expect.any(String) });
    expect((await client.send(request({ environment: "sandbox" }))).status).toBe(200);
    expect(production.received).toHaveLength(1);
    expect(production.received[0]).toMatchObject({
      deviceToken: DEVICE_TOKEN,
      payload: '{"aps":{}}',
    });
    expect(sandbox.received).toHaveLength(1);
    // The wrong way round Apple refuses them.
    const swapped = connect({ production: sandboxKey, sandbox: productionKey });
    expect(await swapped.send(request())).toMatchObject({
      status: 403,
      reason: "InvalidProviderToken",
    });
    swapped.close();
  });

  it("asks nobody for an environment without a key", async () => {
    const only = connect({ sandbox: sandboxKey });
    expect(await only.send(request())).toEqual({ status: 403, reason: "MissingProviderToken" });
    expect(production.received).toHaveLength(0);
    only.close();
  });

  it("uses one provider token for 50 minutes, on all connections", async () => {
    const used = () => production.received.map((r) => r.headers.authorization);
    await client.send(request());
    t += 2999;
    await client.send(request({}, "background"));
    expect(new Set(used()).size).toBe(1);
    t += 1;
    expect((await client.send(request())).status).toBe(200);
    expect(new Set(used()).size).toBe(2);
  });

  it("tries a new provider token when Apple calls it expired, but never a young one", async () => {
    const expired = { status: 403, reason: "ExpiredProviderToken" };
    production.answers.push(expired);
    expect(await client.send(request())).toMatchObject(expired);
    expect(production.received).toHaveLength(1);
    t += 1200;
    production.answers.push(expired);
    expect((await client.send(request())).status).toBe(200);
    expect(production.received).toHaveLength(3);
  });

  it("reads the reason, the wait and the time of a refusal", async () => {
    production.answers.push(
      { status: 429, reason: "TooManyRequests", retryAfter: 30 },
      { status: 410, reason: "Unregistered", timestamp: NOW * 1000 + 999 },
    );
    expect(await client.send(request())).toMatchObject({
      status: 429,
      reason: "TooManyRequests",
      retryAfter: 30,
    });
    expect(await client.send(request())).toMatchObject({
      status: 410,
      reason: "Unregistered",
      goneAt: NOW,
    });
  });

  it("sends codes and pushes over separate connections", async () => {
    await client.send(request());
    await client.send(request());
    await client.send(request({}, "background"));
    expect(production.connections).toBe(2);
  });

  it("opens a new connection after silence, a cut, and when Apple is back", async () => {
    client.close();
    client = connect({ production: productionKey }, 200);
    for (const [i, trouble] of (["silence", "cut"] as const).entries()) {
      production.answers.push(trouble);
      await expect(client.send(request())).rejects.toThrow();
      expect((await client.send(request())).status).toBe(200);
      expect(production.connections).toBe(i + 2);
    }
    const port = Number(new URL(production.url).port);
    await production.stop();
    await expect(client.send(request())).rejects.toThrow();
    await production.start(port);
    expect((await client.send(request())).status).toBe(200);
  });

  it("does not wait longer for a connection that never comes about", async () => {
    // It takes the connection and never says a word of TLS.
    const open = new Set<Socket>();
    const mute = createServer((s) => {
      open.add(s);
      s.resume();
      s.on("error", () => {});
      s.on("close", () => open.delete(s));
    });
    await new Promise<void>((done) => mute.listen(0, "127.0.0.1", done));
    const url = `https://127.0.0.1:${(mute.address() as AddressInfo).port}`;
    const waiting = new Http2ApnsClient({
      urls: { production: url, sandbox: url },
      tokens: tokenProviders({ ...APPLE, keys: { production: productionKey } }),
      timeoutMs: 200,
    });
    try {
      const began = performance.now();
      for (let i = 0; i < 2; i++) {
        // The log tells this from a connection that Apple refuses, which has a code.
        await expect(waiting.send(request())).rejects.toMatchObject({
          cause: { message: "no connection to apns" },
        });
      }
      expect(performance.now() - began).toBeLessThan(2000);
      // Nor is each attempt left behind as an open connection.
      await expect.poll(() => open.size).toBe(0);
    } finally {
      waiting.close();
      for (const s of open) {
        s.destroy();
      }
      await new Promise((done) => mute.close(done));
    }
  });
});
