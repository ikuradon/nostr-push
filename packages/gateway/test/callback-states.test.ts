/**
 * What a user and an operator see of NIP-9A callbacks (GUIDE §1.1, §1.4, §1.5), end to end: the
 * state of each relay, readiness, gaps, health and metrics, with relays that do less than they
 * should, or worse.
 */
import http from "node:http";
import { type Diagnostics, type NostrEvent, type Settings, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { CallingRelay, registration } from "./support/calling-relay.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const R1 = "wss://one.example.com/";
const R2 = "wss://two.example.com/";

let h: Harness;
/** Seconds the gateway's clock is ahead. */
let ahead = 0;
const now = () => unixNow() + ahead;
const on = { acceptNip9a: true, limits: { max_subscriptions_per_pubkey: 100 } };
const here = (callback: string) =>
  callback.replace("https://push.example.com", `http://127.0.0.1:${h.gateway.port}`);

beforeAll(async () => {
  h = await createHarness();
  await h.start(on, { now });
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  ahead = 0;
});

let n = 0;
interface Phone {
  name: string;
  settings: Settings & { token: string };
  relays: CallingRelay[];
  rang(): unknown[];
}
/** A phone of alice's with these relays, none of which has the registration yet. */
const phone = async (urls: string[], relays: Record<string, unknown> = {}): Promise<Phone> => {
  const name = `phone-${++n}`;
  const settings = await h.subscribe(alice, await h.push.device(name), {
    preferences: { categories: ["dm", "reply", "mention", "reaction"] },
    relays: { attached: false, nip9a: urls.map((url) => ({ url, d: name })), ...relays },
  });
  return {
    name,
    settings,
    relays: urls.map((url) => new CallingRelay(url, here)),
    rang: () => h.push.for(name).map((p) => p.id),
  };
};
const register = async (p: Phone, relay = p.relays[0] as CallingRelay) =>
  relay.take(registration(alice, A, relay.url, p.name, p.settings.callbacks[relay.url] as string));
/** With one relay that has the registration. */
const registered = async (): Promise<Phone & { relay: CallingRelay }> => {
  const p = await phone([R1]);
  await register(p);
  return { ...p, relay: p.relays[0] as CallingRelay };
};
const toAlice = (content = "hello"): NostrEvent =>
  note(
    bob,
    [
      ["p", A],
      ["nr", String(++n)],
    ],
    content,
  );
const settled = () =>
  waitFor(
    () =>
      h.gateway.store.waitingCallbackBodies().length === 0 && h.gateway.store.queueDepth() === 0,
    8000,
    "an empty inbox",
  );
const seen = async ({ settings }: Phone): Promise<Diagnostics> =>
  (await h.bearer(settings.token, "GET", `/subscriptions/${settings.id}/relays`))
    .body as unknown as Diagnostics;
const callbackOf = async (p: Phone) => {
  const { state, message } = (await seen(p)).relays[0] ?? {};
  return [state?.callback, message];
};

describe("readiness", () => {
  it("a relay counts once it has fetched the challenge, for messages too", async () => {
    const p = await phone([R1, R2]);
    expect((await seen(p)).readiness).toEqual({ public: "none", dm: "none" });
    await register(p);
    expect((await seen(p)).readiness).toEqual({ public: "degraded", dm: "degraded" });
    await register(p, p.relays[1]);
    expect((await seen(p)).readiness).toEqual({ public: "ok", dm: "ok" });
    h.gateway.store.updateSubscription(p.settings.id, { status: "gone" });
    expect((await seen(p)).readiness).toEqual({ public: "none", dm: "none" });
  });

  it("an attached relay and one that calls count side by side", async () => {
    const p = await phone([R1], { attached: true });
    await h.ready();
    await waitFor(async () => (await seen(p)).relays[0]?.state.public === "caught-up");
    expect((await seen(p)).readiness.public).toBe("degraded");
    await register(p);
    expect((await seen(p)).readiness.public).toBe("ok");
  });
});

describe("relays that do less than they should", () => {
  it("one of an older revision asks for no challenge: it stays pending, and rings", async () => {
    const p = await phone([R1]);
    const relay = p.relays[0] as CallingRelay;
    relay.skipsChallenge = true;
    await register(p);
    const e = toAlice();
    await relay.publish(e);
    await settled();
    expect(p.rang()).toEqual([e.id]);
    expect(await callbackOf(p)).toEqual(["callback-pending", null]);
    expect((await seen(p)).readiness.public).toBe("none");
  });

  it("one that brings back what the user wrote does not ring, and nothing is wrong", async () => {
    const p = await registered();
    p.relay.ignoresSelf = true;
    await p.relay.publish(note(alice, [["p", A]], "a note to myself"));
    await settled();
    expect([p.relay.answers, p.rang()]).toEqual([[200], []]);
    expect(await callbackOf(p)).toEqual(["callback-verified", null]);
  });

  it("one that spells its name otherwise rings, one that has another name does not", async () => {
    const p = await registered();
    p.relay.name = "WSS://ONE.example.com:443";
    const e = toAlice();
    await p.relay.publish(e);
    await settled();
    expect(p.rang()).toEqual([e.id]);
    p.relay.name = "wss://inside.example.net/";
    await p.relay.publish(toAlice());
    expect(await callbackOf(p)).toEqual([
      "callback-degraded",
      "the relay calls itself by another name than the one registered",
    ]);
    expect(p.rang()).toEqual([e.id]);
  });

  it("one that forges is told apart until it brings a real event", async () => {
    const p = await registered();
    p.relay.forge = (e) => ({ ...e, content: "not what bob wrote" });
    await p.relay.publish(toAlice());
    await settled();
    expect(await callbackOf(p)).toEqual([
      "callback-degraded",
      "the relay sent an event whose id or signature is wrong",
    ]);
    expect((await seen(p)).readiness.public).toBe("none");
    p.relay.forge = (e) => e;
    const e = toAlice();
    await p.relay.publish(e);
    await settled();
    expect(p.rang()).toEqual([e.id]);
    expect(await callbackOf(p)).toEqual(["callback-verified", null]);

    const other = note(bob, [["p", TEST_PUBKEYS.carol]]);
    const body = { id: other.id, relay: R1, event: other };
    await p.relay.post(p.settings.callbacks[R1] as string, body);
    await settled();
    expect(await callbackOf(p)).toEqual([
      "callback-degraded",
      "the relay sent an event that is not for this user",
    ]);
  });
});

describe("gaps", () => {
  const gapOf = async (p: Phone) => (await seen(p)).gap;

  it("more than an hour without the gateway shows, less does not", async () => {
    const p = await registered();
    await h.gateway.stop();
    ahead = 3000;
    await h.start(on, { now });
    expect(await gapOf(p)).toBeNull();
    const last = now();
    await h.gateway.stop();
    ahead += 3700;
    await h.start(on, { now });
    const gap = await gapOf(p);
    expect(Math.abs((gap?.from ?? 0) - last)).toBeLessThanOrEqual(2);
    expect(Math.abs((gap?.until ?? 0) - now())).toBeLessThanOrEqual(2);
    expect((await seen(p)).readiness.public).toBe("degraded");
  });

  it("nor do the hours in which callbacks were turned off go unsaid", async () => {
    const p = await registered();
    const last = now();
    await h.restart({}, { now });
    // The relay is told to come again, not to forget the phone.
    p.relay.tries = 1;
    await p.relay.publish(toAlice());
    expect([p.relay.answers, p.relay.registrations.size]).toEqual([[503], 1]);
    ahead = 7200;
    h.gateway.maintenance();
    await h.restart(on, { now });
    expect(Math.abs(((await gapOf(p))?.from ?? 0) - last)).toBeLessThanOrEqual(2);
    ahead = 0;
    const e = toAlice();
    await p.relay.publish(e);
    await settled();
    expect(p.rang()).toEqual([e.id]);
  });

  it("a phone that comes back is told since when it missed calls", async () => {
    const p = await registered();
    const e = toAlice();
    await p.relay.publish(e);
    await settled();
    ahead = 10;
    h.gateway.store.updateSubscription(p.settings.id, { status: "gone" });
    const first = now();
    await p.relay.publish(toAlice());
    ahead = 250;
    await p.relay.publish(toAlice());
    const device = h.push.devices.get(p.name);
    const back = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: device?.endpoint,
      keys: device?.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(back.body?.status).toBe("active");
    p.settings.token = back.body?.token as string;
    const gap = await gapOf(p);
    expect(Math.abs((gap?.from ?? 0) - first)).toBeLessThanOrEqual(2);
    expect(Math.abs((gap?.until ?? 0) - now())).toBeLessThanOrEqual(2);
    expect(p.rang()).toEqual([e.id]);
  });
});

describe("for the operator", () => {
  it("the metrics say what came, what waits and what was dropped why, and name nobody", async () => {
    await h.restart(on, { now });
    const p = await registered();
    await h.gateway.inbox.stop();
    await p.relay.publish(toAlice());
    p.relay.name = R2;
    await p.relay.publish(toAlice());
    const text = await (await fetch(`http://127.0.0.1:${h.gateway.port}/metrics`)).text();
    expect(text).toContain("nostr_push_callback_bodies_received_total 2\n");
    expect(text).toContain("nostr_push_callback_bodies_stored_total 1\n");
    expect(text).toContain('nostr_push_callback_bodies_dropped_total{reason="other_relay"} 1\n');
    expect(text).toContain("nostr_push_callback_bodies_waiting 1\n");
    expect(text).not.toMatch(/example\.com|[0-9a-f]{64}/);
    await h.restart(on, { now });
  });

  it("a body that does not say how long it is ends at 256 KiB all the same", async () => {
    const p = await registered();
    const send = (bytes: number) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(here(p.settings.callbacks[R1] as string), { method: "POST" });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        const e = toAlice("x".repeat(bytes));
        req.write(JSON.stringify({ id: e.id, relay: R1, event: e }));
        req.end();
      });
    expect([await send(1000), await send(300_000)]).toEqual([200, 413]);
    await settled();
    expect(p.rang()).toHaveLength(1);
  });

  it("a gateway may live on calls alone: messages too, and healthy while it can store", async () => {
    const env = (over: Record<string, string>) =>
      loadConfig({
        GATEWAY_ORIGIN: "https://push.example.com",
        GATEWAY_SECRET_KEY: "11".repeat(32),
        VAPID_PUBLIC_KEY: h.vapid.publicKey,
        VAPID_PRIVATE_KEY: h.vapid.privateKey,
        VAPID_SUBJECT: "mailto:admin@example.com",
        LOG_SALT: "0123456789abcdef",
        ...over,
      });
    expect(() => env({})).toThrow(/ATTACHED_RELAYS/);
    const c = env({ ACCEPT_NIP9A: "1", DM_NOTIFICATIONS: "1" });
    expect([c.attachedRelays, c.dm, c.mayRead.type]).toEqual([[], true, "deny"]);
    expect(() =>
      env({
        ACCEPT_NIP9A: "1",
        DM_NOTIFICATIONS: "1",
        ATTACHED_RELAYS: "wss://relay.example.com",
      }),
    ).toThrow(/read policy/);

    await h.restart({ ...on, attachedRelays: [], mayRead: { type: "deny" } }, { now });
    const health = async () => (await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`)).status;
    expect(await health()).toBe(200);
    const p = await registered();
    const letter = note(bob, [["p", A]], "closed", unixNow(), 1059);
    await p.relay.publish(letter);
    await settled();
    expect(p.rang()).toEqual([letter.id]);
    expect((await seen(p)).readiness).toEqual({ public: "ok", dm: "ok" });

    const { db } = h.gateway.store;
    db.exec("PRAGMA query_only = ON");
    expect(await health()).toBe(503);
    db.exec("PRAGMA query_only = OFF");
    expect(await health()).toBe(200);
  });

  it("no address stands in a log of all this", () => {
    expect(h.logs.join("\n")).not.toMatch(/[A-Za-z0-9_-]{43}|example\.(com|net)/);
  });
});
