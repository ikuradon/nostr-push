/**
 * The whole way: a relay, the reference gateway, the bridge as an operator runs it, a made-up
 * Apple over HTTP/2, and the phone that opens the push. And back: a phone that is gone or gives
 * its handle up ends its subscription at the gateway.
 */
import { createHarness, type Harness, note, waitFor } from "@nostr-push/gateway/testing";
import { base64urlEncode, getPublicKey, utf8Decode } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Device, newDevice, push, wpOf } from "./support/bridge.ts";
import { createWorld, Phone, type World } from "./support/world.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const recipient = getPublicKey(alice);

let world: World;
let h: Harness;
let phone: Phone;
let device: Device;
let keys: { p256dh: string; auth: string };
let id: string;
let token: string;

/** What the phone's extension reads. */
const opened = () =>
  Promise.all(
    phone.alerts().map(async (r) => {
      const plain = await decryptAes128gcm(wpOf(r), device.ua, device.auth);
      return JSON.parse(utf8Decode(plain)) as Record<string, unknown>;
    }),
  );

const status = () => h.gateway.store.getSubscription(id)?.status;

/** Publishes a reply to alice and waits until her phone has it. */
const arrives = async (text: string) => {
  const event = note(bob, [["p", recipient]], text);
  h.relay.publish(event);
  await waitFor(
    async () => (await opened()).some((p) => p.id === event.id && p.preview === text),
    8000,
    text,
  );
};

beforeEach(async () => {
  world = await createWorld();
  h = await createHarness();
  await h.start({ pushOrigins: [{ origin: world.base, proof: true }] });
  phone = new Phone(world);
  device = await newDevice();
  keys = { p256dh: device.p256dh, auth: base64urlEncode(device.auth) };
  const proof = await phone.register(h.vapid.publicKey, { recipient, p256dh: device.p256dh });
  const created = await h.nip98(alice, "POST", "/subscriptions", {
    endpoint: phone.issued.endpoint,
    keys,
    vapid_public_key: h.vapid.publicKey,
    bridge_proof: proof,
  });
  expect(created).toMatchObject({ status: 201, body: { status: "active" } });
  id = created.body?.id as string;
  token = created.body?.token as string;
  await h.ready();
});
afterEach(async () => {
  await h.close();
  await world.close();
});

describe("through a gateway to Apple and back", () => {
  it("brings a reply to the phone, unopened on its way, also when Apple was away", async () => {
    await arrives("the words of a reply");
    expect(JSON.stringify(world.apple.production.received)).not.toContain("words of a reply");
    // The bridge keeps nothing: the gateway sends it again.
    const away = { status: 503, reason: "ServiceUnavailable", retryAfter: 1 };
    world.apple.production.answers.push(away, away);
    await arrives("the words of a second one");
  });

  it("ends the subscription when the app gives its handle up", async () => {
    await arrives("before");
    expect((await phone.request("DELETE", "")).status).toBe(204);
    h.relay.publish(note(bob, [["p", recipient]], "after"));
    await waitFor(() => status() === "gone", 8000, "gone");
    expect(phone.alerts()).toHaveLength(1);
  });

  it("recovers from a phone Apple called gone: new device token, fresh proof, PUT /endpoint", async () => {
    await arrives("one");
    const timestamp = Date.now() + 60_000;
    world.apple.production.answers.push({ status: 410, reason: "Unregistered", timestamp });
    h.relay.publish(note(bob, [["p", recipient]], "two"));
    await waitFor(() => status() === "gone", 8000, "gone");

    // The app starts, gives its new device token, and sends back the code that came to it.
    phone.deviceToken = Phone.newDeviceToken();
    const given = await phone.request("PUT", "/token", { device_token: phone.deviceToken });
    expect(given.status).toBe(202);
    const proof = await phone.confirm({ recipient, p256dh: device.p256dh });
    // The handle works again; the gateway learns it from the app (same endpoint: its token is
    // enough).
    const revived = await h.bearer(token, "PUT", `/subscriptions/${id}/endpoint`, {
      endpoint: phone.issued.endpoint,
      keys,
      vapid_public_key: h.vapid.publicKey,
      bridge_proof: proof,
    });
    expect(revived).toMatchObject({ status: 200, body: { status: "active" } });
    // A revived subscription starts from a fresh baseline; wait until its REQ is caught up.
    await waitFor(
      async () => {
        const d = await h.bearer(token, "GET", `/subscriptions/${id}/relays`);
        const relays = d.body?.relays as { state: Record<string, string> }[] | undefined;
        return relays?.[0]?.state.public === "caught-up";
      },
      8000,
      "revived subscription caught up",
    );
    await arrives("four");
  });

  it("leaves no secret, person or place in the bridge's log, metrics and health", async () => {
    await arrives("private words");
    const first = phone.deviceToken;
    phone.deviceToken = Phone.newDeviceToken();
    await phone.request("PUT", "/token", { device_token: phone.deviceToken });
    await phone.confirm({ recipient, p256dh: device.p256dh });
    world.apple.production.answers.push(
      { status: 403, reason: "InvalidProviderToken" },
      { status: 410, reason: "Unregistered" },
    );
    const { endpoint, handle, handle_secret } = phone.issued;
    const vapid = { ...h.vapid };
    for (const expected of [502, 410]) {
      expect((await push(world, endpoint, { vapid })).status).toBe(expected);
    }
    expect((await push(world, endpoint, { vapid: null })).status).toBe(401);
    await phone.request("DELETE", "");
    expect(world.logs.length).toBeGreaterThan(5);
    const { received } = world.apple.production;
    const [metrics, health] = await Promise.all(
      ["/metrics", "/healthz"].map(async (path) => (await fetch(`${world.base}${path}`)).text()),
    );
    expect(metrics).toContain('push="alert",status="410",reason="Unregistered"} 1');
    const log = [...world.logs, metrics, health].join("\n");
    for (const needle of [
      handle,
      handle_secret,
      first,
      phone.deviceToken,
      recipient,
      device.p256dh,
      h.vapid.publicKey,
      "127.0.0.1",
      ...received.flatMap((r) =>
        Object.values(JSON.parse(r.payload)).filter((v) => typeof v === "string"),
      ),
      ...received.map((r) => String(r.headers.authorization)),
    ]) {
      expect(log).not.toContain(needle);
    }
  });
});
