/** What strangers can make the bridge do, and what they learn from it. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BridgeConfig, DEFAULT_LIMITS } from "../src/config.ts";
import { clientKey } from "../src/limits.ts";
import {
  type Ctx,
  call,
  DEVICE_TOKEN,
  type Issued,
  issue,
  lastChallenge,
  setup,
  verify,
} from "./support/bridge.ts";

const HOUR = 3600;

let ctx: Ctx;
const start = async (over: Partial<BridgeConfig> = {}) => {
  ctx = await setup({ trustProxy: true, ...over });
};
beforeEach(() => start());
afterEach(async () => {
  await ctx.close();
});

let phones = 0;
/** A device token no other test uses. */
const phone = () => (++phones).toString(16).padStart(64, "0");

/** Asks for a handle from `address`, as the proxy in front reports it. */
const ask = (address: string, deviceToken: string = phone()) =>
  call(
    ctx,
    "POST",
    "/v1/handles",
    { device_token: deviceToken, vapid_public_key: ctx.vapid.publicKey },
    // Only the last hop is the proxy's word; what stands before it the client wrote itself.
    { "x-forwarded-for": `192.0.2.99, ${address}` },
  );

const giveToken = (h: Issued, deviceToken: string, address = "192.0.2.1") =>
  call(
    ctx,
    "PUT",
    `/v1/handles/${h.handle}/token`,
    { device_token: deviceToken },
    { authorization: `Bearer ${h.handle_secret}`, "x-forwarded-for": address },
  );

/** Asks `times` times and expects the last one to be refused for `retryAfter` seconds. */
const refusedAfter = async (
  times: number,
  retryAfter: number,
  once: () => ReturnType<typeof ask>,
) => {
  for (let i = 0; i < times; i++) {
    expect((await once()).status).toBe(201);
  }
  const r = await once();
  expect(r).toMatchObject({ status: 429, body: { error: "rate" } });
  expect(r.headers.get("retry-after")).toBe(String(retryAfter));
};

describe("limits", () => {
  it("gives one address 20 handles an hour, new device tokens included", async () => {
    await refusedAfter(20, HOUR, () => ask("192.0.2.1"));
    expect((await ask("192.0.2.2")).status).toBe(201);
    ctx.now.t += HOUR - 1;
    expect((await ask("192.0.2.1")).headers.get("retry-after")).toBe("1");
    ctx.now.t += 1;
    const h = (await ask("192.0.2.1")).body as Issued;
    for (let i = 1; i < 20; i++) {
      expect((await giveToken(h, phone())).status).toBe(202);
    }
    expect((await giveToken(h, phone())).status).toBe(429);
  });

  it("counts a /64 as one address", async () => {
    let i = 0;
    await refusedAfter(20, HOUR, () => ask(`2001:db8:0:1::${(++i).toString(16)}`));
    expect((await ask("2001:db8:0:2::1")).status).toBe(201);
  });

  it("sends a device three codes an hour", async () => {
    await refusedAfter(3, HOUR, () => ask("192.0.2.1", DEVICE_TOKEN));
    expect(ctx.apns.sent).toHaveLength(3);
    ctx.now.t += HOUR;
    expect((await ask("192.0.2.1", DEVICE_TOKEN)).status).toBe(201);
    expect(ctx.apns.sent).toHaveLength(4);
  });

  it("leaves a code on its way good when the phone asks again from another network", async () => {
    const h = (await ask("192.0.2.1", DEVICE_TOKEN)).body as Issued;
    for (let i = 0; i < 2; i++) {
      await giveToken(h, DEVICE_TOKEN);
    }
    const code = lastChallenge(ctx);
    expect((await giveToken(h, DEVICE_TOKEN, "198.51.100.1")).status).toBe(202);
    expect(ctx.apns.sent).toHaveLength(3);
    expect((await verify(ctx, h, {}, code)).status).toBe(200);
  });

  it("does not count codes Apple never took, however often the phone asks again", async () => {
    const h = await issue(ctx);
    const next = phone();
    for (let i = 0; i < 25; i++) {
      // Apple is away, then it refuses the bridge itself.
      const [answer, status] = (
        [
          [new Error("away"), 503],
          [{ status: 503 }, 503],
          [{ status: 403, reason: "InvalidProviderToken" }, 502],
        ] as const
      )[i % 3] as [Error | { status: number }, number];
      ctx.apns.answers.push(answer, answer);
      expect((await ask("192.0.2.1", DEVICE_TOKEN)).status).toBe(status);
      expect((await giveToken(h, next)).status).toBe(status);
      ctx.now.t += 30;
    }
    expect((await ask("192.0.2.1", DEVICE_TOKEN)).status).toBe(201);
    expect((await giveToken(h, next)).status).toBe(202);
  });

  it("counts invented device tokens for the address that brings them", async () => {
    for (let i = 0; i < 20; i++) {
      const reason = i % 2 ? "BadDeviceToken" : "DeviceTokenNotForTopic";
      ctx.apns.answers.push({ status: 400, reason });
      expect((await ask("192.0.2.1")).status).toBe(i % 2 ? 400 : 502);
    }
    expect((await ask("192.0.2.1")).status).toBe(429);
    expect(ctx.apns.sent).toHaveLength(20);
  });

  it("sends 60 codes a minute at most, all phones together", async () => {
    let i = 0;
    await refusedAfter(60, 60, () => ask(`192.0.2.${++i}`));
    ctx.now.t += 60;
    expect((await ask("192.0.2.200")).status).toBe(201);
  });

  it("confirms ten handles for a device; one that is given up makes room for the same code", async () => {
    await ctx.close();
    await start({ limits: { ...DEFAULT_LIMITS, codesPerDeviceHour: 100 } });
    const handles: Issued[] = [];
    for (let i = 0; i < 10; i++) {
      handles.push(await issue(ctx));
    }
    const eleventh = (await ask("192.0.2.1", DEVICE_TOKEN)).body as Issued;
    const refused = await verify(ctx, eleventh);
    expect(refused).toMatchObject({ status: 429, body: { error: "limit" } });
    expect(refused.headers.get("retry-after")).toBe("3600");
    const [first] = handles as [Issued];
    await call(ctx, "DELETE", `/v1/handles/${first.handle}`, undefined, {
      authorization: `Bearer ${first.handle_secret}`,
    });
    expect((await verify(ctx, eleventh)).status).toBe(200);
  });
});

describe("what a stranger learns", () => {
  it("nothing about a device token that others used: the same answer, and no push", async () => {
    // The phone registers three times, and confirms the last one.
    for (let i = 0; i < 2; i++) {
      await ask("192.0.2.1", DEVICE_TOKEN);
    }
    await issue(ctx);
    ctx.apns.sent.length = 0;
    const known = await ask("198.51.100.1", DEVICE_TOKEN);
    expect(ctx.apns.sent).toHaveLength(0);
    const unknown = await ask("198.51.100.1");
    expect(known.status).toBe(unknown.status);
    expect(Object.keys(known.body as object)).toEqual(Object.keys(unknown.body as object));
    // A code that was never sent cannot be guessed either; it fails like any wrong one.
    const wrong = await verify(ctx, known.body as Issued, {}, "guess");
    expect(wrong).toEqual(await verify(ctx, unknown.body as Issued, {}, "guess"));
    // It is refused after its own three, like for a device token nobody has used.
    await ask("198.51.100.1", DEVICE_TOKEN);
    await ask("198.51.100.1", DEVICE_TOKEN);
    expect((await ask("198.51.100.1", DEVICE_TOKEN)).status).toBe(429);
    expect(ctx.apns.sent).toHaveLength(1);
  });

  it("nothing about a handle: a wrong secret and an unknown handle get the same answer", async () => {
    const h = await issue(ctx);
    const as = { ...h, handle_secret: "wrong" };
    const unknown = { ...as, handle: "unknown" };
    expect((await giveToken(as, DEVICE_TOKEN)).status).toBe(401);
    expect(await giveToken(as, DEVICE_TOKEN)).toMatchObject({
      body: (await giveToken(unknown, DEVICE_TOKEN)).body,
    });
    expect((await verify(ctx, unknown, {}, "code")).body).toEqual(
      (await verify(ctx, as, {}, "code")).body,
    );
  });

  it("the code goes to the device only, never into an answer", async () => {
    const r = await ask("192.0.2.1", DEVICE_TOKEN);
    expect(JSON.stringify(r.body)).not.toContain(lastChallenge(ctx));
  });
});

it("warns once when a proxy is in front and is not trusted: all phones would share a limit", async () => {
  await ctx.close();
  await start({ trustProxy: false });
  await ask("192.0.2.1");
  await ask("192.0.2.2");
  expect(ctx.logs.filter((l) => l.includes("TRUST_PROXY=1"))).toHaveLength(1);
  expect(ctx.logs.join("\n")).not.toContain("192.0.2");
});

it.each([
  ["203.0.113.7", "203.0.113.7"],
  ["::ffff:203.0.113.7", "203.0.113.7"],
  ["2001:DB8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
  ["2001:db8::1", "2001:db8:0:0::/64"],
  ["::1", "0:0:0:0::/64"],
  ["fe80::1%en0", "fe80:0:0:0::/64"],
  ["64:ff9b::203.0.113.7", "64:ff9b:0:0::/64"],
  ["1::2:3:4:5:6:7", "1:0:2:3::/64"],
])("%s counts as %s", (address, key) => {
  expect(clientKey(address)).toBe(key);
});
