/** `fixtures/native`: that the files are current, true to a gateway and a bridge, and complete. */
import { readdirSync, readFileSync } from "node:fs";
import { createHarness, type Harness, note, waitFor } from "@nostr-push/gateway/testing";
import {
  type BridgeProof,
  base64urlDecode,
  payloadType,
  utf8Decode,
  verifyBridgeProof,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm } from "@nostr-push/protocol/webpush";
import { afterEach, describe, expect, it } from "vitest";
import { wpOf } from "./support/bridge.ts";
import { NATIVE_FIXTURES, nativeFixtures } from "./support/native.ts";
import { createWorld, Phone, type World } from "./support/world.ts";

const { recipient: person, bob } = TEST_SECRET_KEYS;

const file = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(name, NATIVE_FIXTURES), "utf8")) as T;

interface Push {
  name: string;
  gateway: string;
  type: string;
  payload: Record<string, unknown>;
  apns: { aps: unknown; wp: string };
}
interface Keys {
  recipient: string;
  gateways: { origin: string; private_key: string; p256dh: string; auth: string }[];
}
interface Answer {
  request: string;
  status: number;
  body: Record<string, unknown>;
}

const keys = file<Keys>("keys.json");
const [, ...pushes] = file<Push[]>("pushes.json");

/** Opens a push as an app does that knows only its keys. */
const open = async (apns: { wp: string }): Promise<{ origin: string; payload: unknown }[]> => {
  const opened = [];
  for (const g of keys.gateways) {
    const pair = {
      privateKey: base64urlDecode(g.private_key),
      publicKey: base64urlDecode(g.p256dh),
    };
    const plain = await decryptAes128gcm(
      wpOf({ payload: JSON.stringify(apns) }),
      pair,
      base64urlDecode(g.auth),
    ).catch(() => undefined);
    if (plain) {
      opened.push({ origin: g.origin, payload: JSON.parse(utf8Decode(plain)) as unknown });
    }
  }
  return opened;
};

it("are what the command writes today (pnpm fixtures)", async () => {
  const written = await nativeFixtures();
  const there = readdirSync(NATIVE_FIXTURES).filter((name) => name.endsWith(".json"));
  expect(there.sort()).toEqual(Object.keys(written).sort());
  for (const [name, text] of Object.entries(written)) {
    expect(readFileSync(new URL(name, NATIVE_FIXTURES), "utf8"), name).toBe(text);
  }
});

it.each(pushes)("$name: only the keys for its gateway open it", async (p) => {
  expect(await open(p.apns)).toEqual([{ origin: p.gateway, payload: p.payload }]);
  expect(payloadType(p.payload)).toBe(p.type);
});

it("have every error of the NIP, with its status", () => {
  const nip = readFileSync(new URL("../../../spec/NIP-WP.md", import.meta.url), "utf8");
  const table = nip.split("### Errors")[1]?.split("\n## ")[0] ?? "";
  const listed = [...table.matchAll(/^\| ([\d /]+) \| (`.*?`) \|/gm)].flatMap((row) => {
    const statuses = (row[1] as string).split(" / ");
    const codes = [...(row[2] as string).matchAll(/`(\w+)`/g)].map((m) => m[1]);
    return codes.map((code, i) => `${statuses[i] ?? statuses[0]} ${code}`);
  });
  const { gateway } = file<{ gateway: Answer[] }>("errors.json");
  const ours = gateway.map((e) => `${e.status} ${e.body.error}`);
  expect(listed.length).toBeGreaterThan(15);
  expect(ours.slice(0, listed.length).sort()).toEqual(listed.sort());
});

it("say of each proof what a gateway would", () => {
  const { pubkeys, cases } = file<{
    pubkeys: string[];
    cases: {
      name: string;
      valid: boolean;
      now: number;
      request: { endpoint: string; vapid_public_key: string; recipient: string; p256dh: string };
      bridge_proof: BridgeProof;
    }[];
  }>("proofs.json");
  for (const { name, valid, now, request, bridge_proof } of cases) {
    const { vapid_public_key: vapidPublicKey, ...rest } = request;
    const req = { ...rest, vapidPublicKey };
    const said = verifyBridgeProof(bridge_proof, req, { listedPubkeys: pubkeys, now });
    expect(said.ok, name).toBe(valid);
  }
});

describe("a gateway and a bridge", () => {
  let world: World;
  let h: Harness;
  afterEach(async () => {
    await h.close();
    await world.close();
  });

  it("send the same, but for ids, times and addresses", async () => {
    world = await createWorld();
    h = await createHarness();
    let clock = Math.floor(Date.now() / 1000);
    await h.start({ timing: { burstLimit: 3, burstWindowSeconds: 60 } }, { now: () => clock });
    // Without a list of known push services an address has to be activated first.
    h.gateway.config.pushOrigins = undefined;
    const phone = new Phone(world);
    await phone.register(h.vapid.publicKey);
    const [device] = keys.gateways as [Keys["gateways"][number]];
    const created = await h.nip98(person, "POST", "/subscriptions", {
      endpoint: phone.issued.endpoint,
      keys: { p256dh: device.p256dh, auth: device.auth },
      vapid_public_key: h.vapid.publicKey,
      expires_at: clock + 3600,
      preferences: { categories: ["dm", "reply"] },
    });
    const { id, token } = created.body as { id: string; token: string };

    const came: Record<string, unknown>[] = [];
    /** The next push, as the phone opens it. */
    const next = async () => {
      const at = came.length;
      const r = await waitFor(() => phone.alerts()[at], 8000, `push ${at + 1}`);
      const apns = JSON.parse(r.payload) as Push["apns"];
      expect(apns.aps).toEqual(pushes[0]?.apns.aps);
      const [opened] = await open(apns);
      const payload = opened?.payload as Record<string, unknown>;
      came.push(payload);
      return payload;
    };
    /** The push of that name, with what each run draws anew left open. */
    const like = (name: string) => {
      const { payload } = pushes.find((p) => p.name === name) as Push;
      const drawn = ["id", "sub", "relay", "created_at", "activation", "expiring"];
      return Object.fromEntries(
        Object.entries(payload).map(([k, v]) => [
          k,
          drawn.includes(k) ? expect.any(typeof v === "number" ? Number : String) : v,
        ]),
      );
    };

    const activation = await next();
    expect(activation).toEqual(like("activation"));
    const code = activation.activation;
    await h.bearer(token, "POST", `/subscriptions/${id}/activate`, { code });
    await h.ready();
    h.gateway.maintenance();
    expect(await next()).toEqual(like("expiring"));
    await h.bearer(token, "POST", `/subscriptions/${id}/test`);
    expect(await next()).toEqual(like("test"));

    const tags = [["p", keys.recipient]];
    const say = (text: string, ...more: string[][]) =>
      h.relay.publish(note(bob, [...tags, ["e", "0".repeat(64)], ...more], text, clock));
    const text = like("reply with name and text").preview as string;
    say(text);
    expect(await next()).toEqual(like("reply with name and text"));
    say(text, ["-"]);
    expect(await next()).toEqual(like("reply without name and text"));
    h.relay.publish(note(bob, tags, "sealed", clock, 1059));
    expect(await next()).toEqual(like("message"));
    // Beyond three within a minute they are counted, and told together afterwards.
    for (let i = 0; i < 4; i++) {
      say(`and another one, ${i}`);
    }
    const counted = { outcome: "coalesced" };
    await waitFor(
      () => h.gateway.metrics.get("nostr_push_events_evaluated_total", counted) === 4,
      8000,
      "four counted",
    );
    clock += 61;
    expect(await next()).toEqual(like("wake with a number"));

    // The answers and the document have the members the files show.
    const members = (o: unknown) => Object.keys(o as object).sort();
    const { gateway } = file<{ gateway: Answer[] }>("answers.json");
    expect(members(gateway[0]?.body)).toEqual(members(created.body));
    const listed = await h.nip98(person, "GET", "/subscriptions");
    const shown = gateway.find((a) => a.request === "GET /v1/subscriptions");
    const [ours, theirs] = [shown?.body, listed.body].map(
      (list) => (list as { subscriptions: unknown[] }).subscriptions[0],
    );
    expect(members(ours)).toEqual(members(theirs));
  });
});
