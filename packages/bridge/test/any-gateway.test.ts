/**
 * A gateway that never heard of the bridge, and an app that tells the bridge no name: the whole way
 * to the first reply, and what each of the two servers gives away about the other's side.
 */
import { createHarness, type Harness, note, waitFor } from "@nostr-push/gateway/testing";
import {
  type BridgeProof,
  base64urlEncode,
  blindedRecipient,
  bytesToHex,
  getPublicKey,
  randomBytes,
  utf8Decode,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newDevice, wpOf } from "./support/bridge.ts";
import { createWorld, Phone, type World } from "./support/world.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const person = getPublicKey(alice);

let world: World;
let h: Harness;
/** Every answer the two gave. */
let said: { bridge: string[]; gateway: string[] };

beforeEach(async () => {
  world = await createWorld();
  h = await createHarness();
  await h.start({ acceptBridges: true });
  said = { bridge: [], gateway: [] };
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
    const res = await real(...args);
    const from = String(args[0]).startsWith(world.base) ? said.bridge : said.gateway;
    from.push(await res.clone().text());
    return res;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await h.close();
  await world.close();
});

it("brings a reply through a gateway that does not know the bridge, and neither tells on the other", async () => {
  const gateway = `http://127.0.0.1:${h.gateway.port}`;
  const about = await fetch(`${gateway}/.well-known/nostr-push.json`);
  expect(await about.json()).toMatchObject({
    push_origins: [{ origin: h.push.origin }],
    features: ["activation", "bridges", "blinded_proof"],
  });

  const phone = new Phone(world);
  const device = await newDevice();
  const blind = bytesToHex(randomBytes(32));
  const proof = await phone.register(h.vapid.publicKey, {
    recipient_hash: blindedRecipient(blind, person),
    p256dh: device.p256dh,
  });
  const auth = base64urlEncode(device.auth);
  const created = await h.nip98(alice, "POST", "/subscriptions", {
    endpoint: phone.issued.endpoint,
    keys: { p256dh: device.p256dh, auth },
    vapid_public_key: h.vapid.publicKey,
    bridge_proof: { ...(proof as BridgeProof), blind },
  });
  expect(created).toMatchObject({ status: 201, body: { status: "pending_activation" } });
  const { id, token } = created.body as { id: string; token: string };

  /** The nth alert, as the phone's extension reads it. */
  const opened = async (n: number) => {
    const r = await waitFor(() => phone.alerts()[n - 1], 8000, `alert ${n}`);
    const plain = await decryptAes128gcm(wpOf(r), device.ua, device.auth);
    return JSON.parse(utf8Decode(plain)) as Record<string, unknown>;
  };
  const activation = (await opened(1)).activation as string;
  const answer = await h.bearer(token, "POST", `/subscriptions/${id}/activate`, {
    code: activation,
  });
  expect(answer.status).toBe(204);
  await h.ready();
  h.relay.publish(note(bob, [["p", person]], "the words of a reply"));
  expect(await opened(2)).toMatchObject({ to: person, sub: id, preview: "the words of a reply" });

  // All that either of them can be asked, and what they wrote down meanwhile.
  await h.nip98(alice, "GET", "/subscriptions");
  await h.nip98(alice, "GET", `/subscriptions/${id}`);
  await h.bearer(token, "GET", `/subscriptions/${id}/relays`);
  await phone.request("PUT", "/token", { device_token: phone.deviceToken });
  for (const at of [gateway, world.base]) {
    await fetch(`${at}/healthz`);
    expect(await (await fetch(`${at}/metrics`)).text()).toContain("nostr_push");
  }
  await fetch(`${world.base}/.well-known/nostr-push-bridge.json`);
  await phone.request("DELETE", "");
  expect(world.logs.join("\n")).toContain('"msg":"delivery"');
  expect(h.logs.join("\n")).toContain('"msg":"subscription created"');

  const fromBridge = [...said.bridge, ...world.logs].join("\n");
  const onlyGateway = {
    person,
    user: h.gateway.logger.user(person),
    id,
    token,
    blind,
    auth,
    activation,
  };
  for (const [name, value] of Object.entries(onlyGateway)) {
    expect(value.length, name).toBeGreaterThan(10);
    expect(fromBridge, name).not.toContain(value);
  }
  const fromGateway = [...said.gateway, ...h.logs].join("\n");
  const { handle, handle_secret } = phone.issued;
  const onlyBridge = { phone: phone.deviceToken, handle, handle_secret, code: phone.code() };
  for (const [name, value] of Object.entries(onlyBridge)) {
    expect(value.length, name).toBeGreaterThan(10);
    expect(fromGateway, name).not.toContain(value);
  }
});
