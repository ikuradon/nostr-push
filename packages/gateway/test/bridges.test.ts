/** Bridges nobody listed (`ACCEPT_BRIDGES`): who gets in, and that nobody else is knocked at. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  type BridgeProofInput,
  blindedRecipient,
  metadataSchema,
  signBridgeProof,
  validate,
} from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, describe, expect, it } from "vitest";
import { httpKeyFetcher, OpenActivations } from "../src/bridge.ts";
import type { ConfigInput } from "../src/config.ts";
import type { GatewayOptions } from "../src/gateway.ts";
import { safeRequest } from "../src/net.ts";
import { createHarness, type Harness, waitFor } from "./support/harness.ts";
import type { Device } from "./support/push-service.ts";

const { alice, bob, bridge: BRIDGE_KEY, carol } = TEST_SECRET_KEYS;
const WELL_KNOWN = "/.well-known/nostr-push-bridge.json";
const DOCUMENT = JSON.stringify({ pubkeys: [TEST_PUBKEYS.bridge] });
const BLIND = "5a".repeat(32);

let h: Harness;
const servers: http.Server[] = [];
afterEach(async () => {
  await h?.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((done) => s.close(done));
  }
});

/** A host that answers as told, and what it was asked. */
const host = async (answer: http.RequestListener) => {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    answer(req, res);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
};

/** A bridge that takes every push with the status it is told (201). */
const bridgeHost = (statuses: number[] = []) =>
  host((req, res) => {
    req.resume();
    if (req.url === WELL_KNOWN) {
      res.end(DOCUMENT);
    } else {
      res.writeHead(statuses.shift() ?? 201, { "retry-after": "3600" }).end();
    }
  });

const start = async (over: ConfigInput = {}, opts: GatewayOptions = {}) => {
  h = await createHarness();
  await h.start({ acceptBridges: true, ...over }, opts);
};

let devices = 0;
/** What an app sends to register a handle: version 2 of the proof, unless told otherwise. */
const registration = async (
  origin: string,
  over: { proof?: Partial<BridgeProofInput>; blind?: string; path?: string; key?: Uint8Array } = {},
) => {
  const device: Device = await h.push.device(`phone-${++devices}`);
  const endpoint = `${origin}/v1/apns/production/${over.path ?? device.id}`;
  const signed = {
    endpoint,
    vapidPublicKey: h.vapid.publicKey,
    recipient: blindedRecipient(BLIND, TEST_PUBKEYS.alice),
    p256dh: device.keys.p256dh,
    expiresAt: h.gateway.now() + 600,
    version: 2 as const,
    ...over.proof,
  };
  const proof = signBridgeProof(signed, over.key ?? BRIDGE_KEY);
  return {
    endpoint,
    keys: device.keys,
    vapid_public_key: h.vapid.publicKey,
    bridge_proof: signed.version === 2 ? { ...proof, blind: over.blind ?? BLIND } : proof,
  };
};

const create = async (body: unknown, sk = alice) => {
  const r = await h.nip98(sk, "POST", "/subscriptions", body);
  const wait = r.headers.get("retry-after");
  return [r.status, r.body?.error ?? r.body?.status, ...(wait ? [Number(wait)] : [])];
};

/** Registers a phone and sends its activation code back. */
const active = async (origin: string) => {
  const r = await h.nip98(alice, "POST", "/subscriptions", await registration(origin));
  const { id, token } = r.body as { id: string; token: string };
  const code = h.gateway.store.getSubscription(id)?.activation_code;
  await h.bearer(token, "POST", `/subscriptions/${id}/activate`, { code });
  return id;
};

const features = async () => {
  const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
  const meta = (await res.json()) as { features: string[] };
  expect(validate(metadataSchema, meta).ok).toBe(true);
  return meta.features;
};

const endpointStored = () => h.gateway.store.listSubscriptions().map((s) => s.endpoint);

describe("a bridge nobody listed", () => {
  it("is refused without the switch, and not asked for its document", async () => {
    const bridge = await bridgeHost();
    await start({ acceptBridges: false });
    expect(await create(await registration(bridge.origin))).toEqual([422, "endpoint"]);
    expect(bridge.asked).toEqual([]);
    expect(await features()).toEqual([]);
    h.gateway.config.pushOrigins = [{ origin: bridge.origin, proof: true }];
    expect(await features()).toEqual(["blinded_proof"]);
    expect(await create(await registration(bridge.origin))).toEqual([201, "active"]);
  });

  it("is taken with a proof of either version, and has to answer an activation", async () => {
    const bridge = await bridgeHost();
    await start();
    expect(await features()).toEqual(["activation", "bridges", "blinded_proof"]);
    const body = await registration(bridge.origin);
    const created = await h.nip98(alice, "POST", "/subscriptions", body);
    expect(created).toMatchObject({ status: 201, body: { status: "pending_activation" } });
    const named = { recipient: TEST_PUBKEYS.bob, version: 1 as const };
    expect(await create(await registration(bridge.origin, { proof: named }), bob)).toEqual([
      201,
      "pending_activation",
    ]);
    // The document once, then the two pushes that carry the codes.
    await waitFor(() => bridge.asked.length === 3, 8000, "activation pushes");
    expect(bridge.asked.map((r) => r.replace(/phone-.*/, ""))).toEqual([
      `GET ${WELL_KNOWN}`,
      "POST /v1/apns/production/",
      "POST /v1/apns/production/",
    ]);
    const { id, token } = created.body as { id: string; token: string };
    const code = h.gateway.store.getSubscription(id)?.activation_code;
    const activate = (c: unknown) =>
      h.bearer(token, "POST", `/subscriptions/${id}/activate`, { code: c });
    expect((await activate("wrong")).status).toBe(400);
    expect((await activate(code)).status).toBe(204);
    expect(h.gateway.store.getSubscription(id)?.status).toBe("active");
    // Neither the bytes that hide the person nor the endpoint are kept where nobody needs them.
    expect(h.logs.join("\n")).not.toContain(BLIND);
    expect(JSON.stringify(h.gateway.store.getSubscription(id))).not.toContain(BLIND);
  });

  it("needs a proof that holds, for this person, this gateway and this phone", async () => {
    const bridge = await bridgeHost();
    await start();
    for (const over of [
      { blind: "11".repeat(32) },
      { blind: BLIND.toUpperCase() },
      { proof: { recipient: blindedRecipient(BLIND, TEST_PUBKEYS.bob) } },
      { proof: { recipient: TEST_PUBKEYS.bob, version: 1 as const } },
      { proof: { vapidPublicKey: (await h.push.device("other")).keys.p256dh } },
      { proof: { p256dh: (await h.push.device("another")).keys.p256dh } },
      { proof: { endpoint: `${bridge.origin}/v1/apns/production/another` } },
      { proof: { expiresAt: h.gateway.now() - 1 } },
      { key: carol },
    ]) {
      expect(await create(await registration(bridge.origin, over)), JSON.stringify(over)).toEqual([
        422,
        "bridge_proof",
      ]);
    }
    // As for a browser's unknown push service: without a proof nobody says it is a bridge.
    const { bridge_proof: _, ...without } = await registration(bridge.origin);
    expect(await create(without)).toEqual([422, "endpoint"]);
    expect(endpointStored()).toEqual([]);
    // The document, and once more for the key it does not list. No push.
    expect(bridge.asked).toEqual([`GET ${WELL_KNOWN}`, `GET ${WELL_KNOWN}`]);
  });

  it("is not a host without a document, whatever that host does instead", async () => {
    const none = await host((_req, res) => res.writeHead(404).end());
    const elsewhere = await bridgeHost();
    const redirect = await host((_req, res) =>
      res.writeHead(302, { location: `${elsewhere.origin}${WELL_KNOWN}` }).end(),
    );
    const page = await host((_req, res) => res.end("<html>"));
    let sent = 0;
    const endless = await host((_req, res) => {
      const more = () => {
        while (sent < 10_000_000 && !res.destroyed) {
          sent += 10_000;
          if (!res.write(" ".repeat(10_000))) {
            res.once("drain", more);
            return;
          }
        }
        res.end(DOCUMENT);
      };
      more();
    });
    const slow = await host((_req, res) => {
      res.write("{");
    });
    await start({}, { bridgeKeys: httpKeyFetcher({ allowInsecure: true }, 2000) });

    // One that never comes to an end holds up nobody else.
    let over = false;
    const waiting = create(await registration(slow.origin)).finally(() => {
      over = true;
    });
    const good = await bridgeHost();
    expect(await create(await registration(good.origin))).toEqual([201, "pending_activation"]);
    expect(over).toBe(false);

    for (const { origin } of [none, redirect, page, endless]) {
      expect(await create(await registration(origin))).toEqual([503, "bridge_unavailable", 60]);
    }
    expect(await waiting).toEqual([503, "bridge_unavailable", 60]);
    expect(elsewhere.asked).toEqual([]);
    // Not all of its ten megabytes were read.
    expect(sent).toBeLessThan(10_000_000);
    expect(endpointStored()).toHaveLength(1);
    // Told to wait, whoever asks again does not make the gateway knock again.
    expect((await create(await registration(none.origin)))[0]).toBe(503);
    expect(none.asked).toHaveLength(1);
  });

  it("is never looked for at a private address or an odd port", async () => {
    const asked: string[] = [];
    const real = httpKeyFetcher({ allowInsecure: false });
    await start(
      { allowInsecureEndpoints: false },
      {
        bridgeKeys: (origin) => {
          asked.push(origin);
          return real(origin);
        },
      },
    );
    for (const origin of [
      "https://127.0.0.1",
      "https://10.1.2.3",
      "https://[::1]",
      "http://bridge.example.org",
      "https://bridge.example.org:8443",
    ]) {
      expect(await create(await registration(origin)), origin).toEqual([422, "endpoint"]);
    }
    expect(asked).toEqual([]);
    // A name that leads there gets the same answer as a host that is away.
    expect(await create(await registration("https://localhost"))).toEqual([
      503,
      "bridge_unavailable",
      60,
    ]);
    const inside = await bridgeHost();
    const { port } = new URL(inside.origin);
    const strict = { allowInsecure: false };
    await expect(
      safeRequest(`https://localhost:${port}${WELL_KNOWN}`, { method: "GET" }, strict),
    ).rejects.toThrow("no public address");
    expect(inside.asked).toEqual([]);
  });

  it("does not let one client send the gateway to host after host", async () => {
    const asked: string[] = [];
    await start(
      {},
      {
        bridgeKeys: async (origin) => {
          asked.push(origin);
          return { pubkeys: [TEST_PUBKEYS.bridge] };
        },
      },
    );
    const at = async (n: number) => create(await registration(`https://b${n}.example.org`));
    // Nothing is stored: only the looks matter here.
    h.gateway.config.limits.max_subscriptions_per_pubkey = 0;
    for (let i = 0; i < 10; i++) {
      expect(await at(i)).toEqual([429, "limit"]);
    }
    expect(await at(10)).toEqual([503, "bridge_unavailable", 60]);
    // One that is known goes on.
    expect(await at(3)).toEqual([429, "limit"]);
    expect(asked).toHaveLength(10);
  });

  it("gets no more activation pushes than it may leave unanswered", async () => {
    const bridge = await bridgeHost();
    let clock = Math.floor(Date.now() / 1000);
    await start({ maxPendingPerBridge: 2 }, { now: () => clock });
    const first = await h.nip98(alice, "POST", "/subscriptions", await registration(bridge.origin));
    clock += 100;
    expect(await create(await registration(bridge.origin))).toEqual([201, "pending_activation"]);
    expect(await create(await registration(bridge.origin))).toEqual([429, "rate", 3500]);
    expect(endpointStored()).toHaveLength(2);
    const { id, token } = first.body as { id: string; token: string };
    expect((await h.bearer(token, "POST", `/subscriptions/${id}/test`)).status).toBe(429);
    // An activation makes room.
    const code = h.gateway.store.getSubscription(id)?.activation_code;
    await h.bearer(token, "POST", `/subscriptions/${id}/activate`, { code });
    expect(await create(await registration(bridge.origin))).toEqual([201, "pending_activation"]);
  });

  it("does not lose its room to a single phone", () => {
    const open = new OpenActivations(300);
    const at = (handle: string) => `https://bridge.example.org/v1/apns/production/${handle}`;
    for (let i = 0; i < 5; i++) {
      expect(open.open(at("one"), 1000)).toBe(0);
    }
    expect(open.open(at("one"), 1600)).toBe(3000);
    expect(open.open(at("two"), 1600)).toBe(0);
    expect(open.open(at("one"), 4600)).toBe(0);
  });

  it("cannot hold up a browser's push, whatever number of hosts somebody brings", async () => {
    const waiting: (() => void)[] = [];
    const sent: string[] = [];
    await start(
      { limits: { max_subscriptions_per_pubkey: 100 } },
      {
        bridgeKeys: async () => ({ pubkeys: [TEST_PUBKEYS.bridge] }),
        transport: async (endpoint) => {
          sent.push(endpoint);
          if (!endpoint.startsWith(h.push.origin)) {
            // Its host takes the push and never gets to the end of its answer.
            await new Promise<void>((done) => waiting.push(done));
          }
          return { status: 201 };
        },
      },
    );
    for (let i = 0; i < 40; i++) {
      const body = await registration(`https://b${i % 10}.example.org`);
      expect(await create(body)).toEqual([201, "pending_activation"]);
    }
    const browser = await h.push.device("browser");
    const { id, token } = await h.subscribe(bob, browser);
    await h.bearer(token, "POST", `/subscriptions/${id}/test`);
    try {
      await waitFor(() => sent.includes(browser.endpoint), 3000, "the browser's push");
      expect(waiting).toHaveLength(8);
    } finally {
      // The others are not forgotten: they come when a place is free.
      await waitFor(() => {
        for (const done of waiting.splice(0)) {
          done();
        }
        return sent.length === 41;
      });
    }
  });

  it.each([
    ["on", true],
    ["off again", false],
  ])("keeps its subscriptions when it refuses a key, with the switch %s", async (_, still) => {
    const bridge = await bridgeHost([201, 201, 403, 403, 403, 429]);
    await start();
    const [one, two] = [await active(bridge.origin), await active(bridge.origin)];
    const pushTo = async (id: string, count: number) => {
      const sub = h.gateway.store.getSubscription(id);
      h.gateway.enqueueControl(sub as NonNullable<typeof sub>, { v: 1, type: "test" });
      await waitFor(() => bridge.asked.length === count, 8000, `request ${count}`);
    };
    await waitFor(() => bridge.asked.length === 3, 8000, "activation pushes");
    await h.restart({ acceptBridges: still });
    for (const count of [4, 5, 6]) {
      await pushTo(one, count);
    }
    // One phone that is throttled does not slow down the other.
    await pushTo(one, 7);
    await pushTo(two, 8);
    expect(h.gateway.store.getSubscription(one)?.status).toBe("active");
  });
});

describe("REFUSED_HOSTS", () => {
  it("keep a host and all below it out, and end what is there", async () => {
    const opts = {
      bridgeKeys: async () => ({ pubkeys: [TEST_PUBKEYS.bridge] }),
      transport: async () => ({ status: 201 }),
    };
    await start({}, opts);
    const refused = "https://push.bridge.example.net";
    for (const origin of [refused, "https://bridge.example.org"]) {
      expect(await create(await registration(origin))).toEqual([201, "pending_activation"]);
    }
    await h.restart({ acceptBridges: true, refusedHosts: ["Bridge.example.net"] }, opts);
    expect(h.gateway.store.listSubscriptions().map((s) => s.status)).toEqual([
      "gone",
      "pending_activation",
    ]);
    for (const origin of [refused, "https://bridge.example.net", "https://bridge.example.net."]) {
      expect(await create(await registration(origin)), origin).toEqual([422, "endpoint"]);
    }
    expect(await create(await registration("https://otherbridge.example.net"))).toEqual([
      201,
      "pending_activation",
    ]);
  });
});
