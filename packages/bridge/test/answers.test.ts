/** Each answer of Apple, over HTTP/2, and what the gateway is told (GUIDE §3). */
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppleAnswer } from "./support/apple.ts";
import { push } from "./support/bridge.ts";
import { createWorld, Phone, type World } from "./support/world.ts";

const vapid = await generateVapidKeys();

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
afterAll(async () => {
  await world.close();
});

const deliver = (phone: Phone, opts: { plaintext?: string } = {}) =>
  push(world, phone.issued.endpoint, { vapid, ...opts });

const registered = async (): Promise<Phone> => {
  const phone = new Phone(world);
  await phone.register(vapid.publicKey);
  return phone;
};

/** Refusals of the bridge itself: its settings are wrong, the phone is not. */
const SET_UP_WRONG: [number, string][] = [
  [400, "BadCollapseId"],
  [400, "BadExpirationDate"],
  [400, "BadMessageId"],
  [400, "BadPriority"],
  [400, "BadTopic"],
  [400, "DeviceTokenNotForTopic"],
  [400, "DuplicateHeaders"],
  [400, "InvalidPushType"],
  [400, "MissingDeviceToken"],
  [400, "MissingTopic"],
  [400, "PayloadEmpty"],
  [400, "TopicDisallowed"],
  [403, "BadCertificate"],
  [403, "BadCertificateEnvironment"],
  [403, "BadEnvironmentKeyIdInToken"],
  [403, "ExpiredProviderToken"],
  [403, "Forbidden"],
  [403, "InvalidProviderToken"],
  [403, "MissingProviderToken"],
  [403, "UnrelatedKeyIdInToken"],
  [404, "BadPath"],
  [405, "MethodNotAllowed"],
];

const away = (retryAfter: string, answer: AppleAnswer): [string, AppleAnswer, string] => [
  typeof answer === "string" ? answer : `${answer.status} ${answer.reason}`,
  answer,
  retryAfter,
];

describe("Apple answers, the gateway is told", () => {
  it("200: 201, and a location", async () => {
    const phone = await registered();
    const r = await deliver(phone);
    expect(r.status).toBe(201);
    expect(r.headers.get("location")).toMatch(
      new RegExp(`^${phone.issued.endpoint}/m/[-0-9A-F]+$`),
    );
  });

  it.each([
    { status: 400, reason: "BadDeviceToken" },
    { status: 410, reason: "Unregistered", timestamp: Date.now() + 60_000 },
    { status: 410, reason: "ExpiredToken", timestamp: Date.now() + 60_000 },
  ])("$status $reason: 410, from now on without asking Apple", async (answer) => {
    const phone = await registered();
    const { answers, received } = world.apple.production;
    answers.push(answer);
    expect((await deliver(phone)).status).toBe(410);
    const asked = received.length;
    expect((await deliver(phone)).status).toBe(410);
    expect(received).toHaveLength(asked);
  });

  it("410 with a time before the app gave the device token: 503, and the handle stays", async () => {
    const phone = await registered();
    const timestamp = Date.now() - 60_000;
    world.apple.production.answers.push({ status: 410, reason: "Unregistered", timestamp });
    expect((await deliver(phone)).status).toBe(503);
    expect((await deliver(phone)).status).toBe(201);
  });

  it.each(SET_UP_WRONG)("%i %s: 502, and an error in the log", async (status, reason) => {
    const phone = await registered();
    world.apple.production.answers.push({ status, reason });
    expect((await deliver(phone)).status).toBe(502);
    expect(JSON.parse(world.logs.at(-1) ?? "{}")).toMatchObject({
      level: "error",
      msg: "delivery",
      status: 502,
      code: status,
      reason,
    });
    expect((await deliver(phone)).status).toBe(201);
  });

  it("403 to a code: the app gets 502, and the operator an error in the log", async () => {
    world.apple.production.answers.push({ status: 403, reason: "InvalidProviderToken" });
    await expect(new Phone(world).register(vapid.publicKey)).rejects.toThrow(/502/);
    expect(JSON.parse(world.logs.at(-1) ?? "{}")).toMatchObject({
      level: "error",
      msg: "code",
      status: 502,
      code: 403,
      reason: "InvalidProviderToken",
    });
  });

  it("413 PayloadTooLarge: 413", async () => {
    const phone = await registered();
    world.apple.production.answers.push({ status: 413, reason: "PayloadTooLarge" });
    expect((await deliver(phone)).status).toBe(413);
  });

  it("nothing, for an envelope over 4096 bytes: 413 before it is sent", async () => {
    const phone = await registered();
    const asked = world.apple.production.received.length;
    expect((await deliver(phone, { plaintext: "x".repeat(2920) })).status).toBe(413);
    expect(world.apple.production.received).toHaveLength(asked);
    // The largest that fits is taken by Apple, who counts for himself.
    expect((await deliver(phone, { plaintext: "x".repeat(2800) })).status).toBe(201);
  });

  it("429 TooManyRequests: 429 for this phone only", async () => {
    const [busy, other] = [await registered(), await registered()];
    const answer = { status: 429, reason: "TooManyRequests", retryAfter: 40 };
    world.apple.production.answers.push(answer);
    const r = await deliver(busy);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("40");
    expect((await deliver(busy)).status).toBe(429);
    expect((await deliver(other)).status).toBe(201);
  });

  it.each([
    away("60", { status: 429, reason: "TooManyProviderTokenUpdates" }),
    away("30", { status: 400, reason: "IdleTimeout" }),
    away("30", { status: 500, reason: "InternalServerError" }),
    away("30", { status: 503, reason: "ServiceUnavailable" }),
    away("7", { status: 503, reason: "Shutdown", retryAfter: 7 }),
    away("30", "cut"),
  ])("%s: 503, and the next push goes through", async (_, answer, retryAfter) => {
    const phone = await registered();
    world.apple.production.answers.push(answer);
    const r = await deliver(phone);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe(retryAfter);
    expect((await deliver(phone)).status).toBe(201);
  });
});

it("a push goes to the environment of its phone, with that environment's key", async () => {
  const phone = new Phone(world, "sandbox");
  await phone.register(vapid.publicKey);
  const before = world.apple.production.received.length;
  expect((await deliver(phone)).status).toBe(201);
  expect(phone.alerts()).toHaveLength(1);
  expect(world.apple.production.received).toHaveLength(before);
});

it("Apple cannot be reached: 503, and the log says why", async () => {
  const phone = new Phone(world, "sandbox");
  await phone.register(vapid.publicKey);
  await world.apple.sandbox.stop();
  await expect.poll(async () => (await deliver(phone)).status).toBe(503);
  await expect
    .poll(async () => {
      await deliver(phone);
      return JSON.parse(world.logs.at(-1) ?? "{}");
    })
    .toMatchObject({ msg: "delivery", status: 503, reason: "ECONNREFUSED" });
});
