import { generateKeyPairSync, verify } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApnsTokenProvider, Http2ApnsClient } from "../src/apns.ts";

interface Seen {
  headers: http2.IncomingHttpHeaders;
  body: string;
}

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const creds = {
  teamId: "TEAMID0000",
  keyId: "KEYID00000",
  privateKeyPem: pem,
  topic: "com.example.app",
};

let server: http2.Http2Server;
let url: string;
let seen: Seen[];
let reply: (s: Seen) => { status: number; headers?: Record<string, string>; body?: string };

beforeEach(async () => {
  seen = [];
  reply = () => ({ status: 200, headers: { "apns-id": "11111111-2222-3333-4444-555555555555" } });
  server = http2.createServer();
  server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => {
      const s = { headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(s);
      const r = reply(s);
      stream.respond({ ":status": r.status, ...(r.headers ?? {}) });
      stream.end(r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const jwtValid = (authorization: string | undefined): { kid: string; iss: string; iat: number } => {
  const token = (authorization ?? "").replace(/^bearer /, "");
  const [h, p, s] = token.split(".") as [string, string, string];
  expect(
    verify(
      "sha256",
      Buffer.from(`${h}.${p}`),
      { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s, "base64url"),
    ),
  ).toBe(true);
  const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg: string; kid: string };
  expect(header.alg).toBe("ES256");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { iss: string; iat: number };
  return { kid: header.kid, ...claims };
};

describe("Http2ApnsClient", () => {
  it("sends to /3/device/<token> with a provider token and apns headers", async () => {
    const c = new Http2ApnsClient({
      urls: { production: url, sandbox: url },
      tokens: new ApnsTokenProvider(creds, () => 1764720000),
    });
    const res = await c.send({
      environment: "production",
      deviceToken: "ab".repeat(32),
      headers: {
        "apns-push-type": "alert",
        "apns-topic": "com.example.app",
        "apns-priority": "10",
      },
      payload: '{"aps":{}}',
    });
    c.close();
    expect(res).toEqual({ status: 200, apnsId: "11111111-2222-3333-4444-555555555555" });
    expect(seen[0]?.headers[":path"]).toBe(`/3/device/${"ab".repeat(32)}`);
    expect(seen[0]?.headers["apns-push-type"]).toBe("alert");
    expect(seen[0]?.body).toBe('{"aps":{}}');
    expect(jwtValid(seen[0]?.headers.authorization)).toEqual({
      kid: "KEYID00000",
      iss: "TEAMID0000",
      iat: 1764720000,
    });
  });

  it("parses the error reason and Retry-After", async () => {
    reply = () => ({
      status: 429,
      headers: { "retry-after": "30" },
      body: '{"reason":"TooManyRequests"}',
    });
    const c = new Http2ApnsClient({
      urls: { production: url, sandbox: url },
      tokens: new ApnsTokenProvider(creds),
    });
    const res = await c.send({
      environment: "sandbox",
      deviceToken: "ab",
      headers: {},
      payload: "{}",
    });
    c.close();
    expect(res).toEqual({ status: 429, reason: "TooManyRequests", retryAfter: 30 });
  });

  it("reuses the provider token and refreshes it on ExpiredProviderToken", async () => {
    let t = 1764720000;
    const tokens = new ApnsTokenProvider(creds, () => t);
    const c = new Http2ApnsClient({ urls: { production: url, sandbox: url }, tokens });
    const req = {
      environment: "production" as const,
      deviceToken: "ab",
      headers: {},
      payload: "{}",
    };
    await c.send(req);
    t += 60;
    await c.send(req);
    expect(seen[0]?.headers.authorization).toBe(seen[1]?.headers.authorization);
    reply = (s) =>
      s.headers.authorization === seen[0]?.headers.authorization
        ? { status: 403, body: '{"reason":"ExpiredProviderToken"}' }
        : { status: 200 };
    const res = await c.send(req);
    c.close();
    expect(res.status).toBe(200);
    expect(jwtValid(seen.at(-1)?.headers.authorization).iat).toBe(t);
  });

  it("rejects when the server is unreachable", async () => {
    const c = new Http2ApnsClient({
      urls: { production: "http://127.0.0.1:1", sandbox: url },
      tokens: new ApnsTokenProvider(creds),
      timeoutMs: 2000,
    });
    await expect(
      c.send({ environment: "production", deviceToken: "ab", headers: {}, payload: "{}" }),
    ).rejects.toThrow();
    c.close();
  });
});
