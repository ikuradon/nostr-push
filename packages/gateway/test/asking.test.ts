/**
 * What the gateway asks a relay that called it (NIP-9A, GUIDE §1.5), end to end: names and text
 * in the push where everybody may read the event, and the event itself where the relay left it out.
 */
import { type NostrEvent, type Settings, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { Asker, MAX_ASKED } from "../src/relay/asker.ts";
import { CallingRelay, registration } from "./support/calling-relay.ts";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";
import { TestRelay } from "./support/relay.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const B = TEST_PUBKEYS.bob;

let h: Harness;
/** The side of the calling relay that answers questions. */
let served: TestRelay;
const on = { acceptNip9a: true, limits: { max_subscriptions_per_pubkey: 100 } };
/** Time limits short enough to see them end. */
const quick = { anonymousFetchTimeoutMs: 500, anonymousLingerMs: 300 };
const here = (callback: string) =>
  callback.replace("https://push.example.com", `http://127.0.0.1:${h.gateway.port}`);

beforeAll(async () => {
  h = await createHarness();
  await h.start(on);
});
afterAll(async () => {
  await h.close();
});
afterEach(async () => {
  await served.stop();
});

let n = 0;
const phone = async (url: string, refetch: boolean, relays: Record<string, unknown> = {}) => {
  const name = `phone-${++n}`;
  const settings = await h.subscribe(alice, await h.push.device(name), {
    preferences: { categories: ["dm", "reply", "mention", "reaction"] },
    relays: { attached: false, nip9a: [{ url, d: name, refetch }], ...relays },
  });
  const callback = settings.callbacks[url] as string;
  const relay = new CallingRelay(url, here);
  expect((await relay.take(registration(alice, A, url, name, callback))).ok).toBe(true);
  return { name, settings, relay, rang: () => h.push.for(name) };
};
type Phone = Awaited<ReturnType<typeof phone>>;

const serve = async () => {
  served = new TestRelay();
  await served.start();
  return served.url;
};
const toAlice = (content = "hello", tags: string[][] = [], kind = 1): NostrEvent =>
  note(bob, [["p", A], ["nr", String(++n)], ...tags], content, unixNow(), kind);
/** Everybody can read it at the relay, and the relay calls with it. */
const post = async (p: Phone, ...events: NostrEvent[]) => {
  for (const e of events) {
    served.store(e);
  }
  await p.relay.publish(...events);
};
const settled = () =>
  waitFor(
    () =>
      h.gateway.store.waitingCallbackBodies().length === 0 && h.gateway.store.queueDepth() === 0,
    8000,
    "an empty inbox",
  );
const stateOf = async (settings: Settings & { token: string }) => {
  const r = await h.bearer(settings.token, "GET", `/subscriptions/${settings.id}/relays`);
  return (r.body?.relays as unknown[] | undefined)?.[0];
};

describe("names and text", () => {
  it("come with the push where the user allowed the question, for what everybody can read", async () => {
    const url = await serve();
    const [asks, asksNot] = [await phone(url, true), await phone(url, false)];
    const e = toAlice("good morning");
    await post(asksNot, e);
    await settled();
    expect(asksNot.rang()[0]).toMatchObject({ id: e.id, category: "mention" });
    expect(asksNot.rang()[0]).not.toHaveProperty("from");
    expect(asksNot.rang()[0]).not.toHaveProperty("preview");
    expect(served.connections).toBe(0);

    // Not in the relay's public answers: an event only alice may read.
    const closed = toAlice("for alice only", [["acl", A]]);
    await post(asks, e, closed);
    await settled();
    const byId = (id: string) => asks.rang().find((p) => p.id === id);
    expect(byId(e.id)).toMatchObject({ from: B, preview: "good morning", relay: url });
    expect(byId(closed.id)).not.toHaveProperty("from");
    expect(byId(closed.id)).not.toHaveProperty("preview");
    expect(served.reqs.map((r) => r.filters)).toEqual([
      [{ ids: [e.id], limit: 1 }],
      [{ ids: [closed.id], limit: 1 }],
    ]);
  });

  it("never for a protected event or a message, and nobody is asked about those", async () => {
    const p = await phone(await serve(), true);
    const guarded = toAlice("stays here", [["-"]]);
    const letter = toAlice("closed", [], 4);
    // Nor about what the user does not want to hear of: phones here do not ring for reposts.
    await post(p, guarded, letter, toAlice("{}", [], 6));
    await settled();
    expect(p.rang()).toHaveLength(2);
    expect(p.rang().map((x) => x.id)).toEqual(expect.arrayContaining([guarded.id, letter.id]));
    expect(JSON.stringify(p.rang())).not.toMatch(/"from"|"preview"/);
    expect(served.connections).toBe(0);
  });

  it("not from a relay that wants a sign-in: none is given, and the push goes out", async () => {
    const url = await serve();
    served.authRequiredForAll = true;
    const p = await phone(url, true);
    const e = toAlice();
    await post(p, e);
    await settled();
    expect(p.rang()).toHaveLength(1);
    expect(p.rang()[0]).not.toHaveProperty("from");
    expect([served.reqs.length, served.auths]).toEqual([1, 0]);
  });

  it("an attached relay is asked without consent, on the connection there is", async () => {
    await serve();
    await h.ready();
    const p = await phone(h.relay.url, false);
    const before = h.relay.connections;
    const e = toAlice("from the house relay");
    h.relay.store(e);
    await p.relay.publish(e);
    await settled();
    expect(p.rang()[0]).toMatchObject({ from: B, preview: "from the house relay" });
    expect(h.relay.connections).toBe(before);
  });

  it("an event that comes another way while the question is open rings once", async () => {
    const url = await serve();
    const other = `${url}other`;
    const p = await phone(url, true, {
      nip9a: [
        { url, d: "a", refetch: true },
        { url: other, d: "b" },
      ],
    });
    served.holdReqs = () => true;
    const e = toAlice();
    await post(p, e);
    await waitFor(() => served.held.length === 1);
    const body = { id: e.id, relay: other, event: e };
    await p.relay.post(p.settings.callbacks[other] as string, body);
    await waitFor(() => p.rang().length === 1);
    served.releaseHeld();
    await settled();
    expect(p.rang()).toHaveLength(1);
  });
});

describe("an event the relay left out", () => {
  it("is fetched with consent and told; without, the user sees why nothing comes", async () => {
    const url = await serve();
    const [asks, asksNot] = [await phone(url, true), await phone(url, false)];
    const [e, hidden] = [toAlice("fetched"), toAlice("closed", [["acl", A]])];
    asks.relay.leavesOut = true;
    asksNot.relay.leavesOut = true;
    await post(asks, e);
    await settled();
    expect(asks.rang()).toEqual([
      expect.objectContaining({ id: e.id, from: B, preview: "fetched" }),
    ]);
    expect(await stateOf(asks.settings)).toMatchObject({
      state: { callback: "callback-verified" },
      message: null,
    });

    await post(asks, hidden);
    await asksNot.relay.publish(e);
    await settled();
    for (const p of [asks, asksNot]) {
      expect(await stateOf(p.settings)).toEqual({
        url,
        sources: ["nip9a"],
        state: { callback: "callback-degraded" },
        message: "the relay calls without the event, and the gateway could not read it there",
      });
    }
    expect([asks.rang().length, asksNot.rang().length]).toEqual([1, 0]);
    // The next one that is in order ends it.
    asksNot.relay.leavesOut = false;
    await asksNot.relay.publish(toAlice());
    await settled();
    expect(await stateOf(asksNot.settings)).toMatchObject({
      state: { callback: "callback-verified" },
      message: null,
    });
  });

  it("waits while the relay gives no answer, and is told once it does", async () => {
    await h.restart({ ...on, timing: quick });
    const p = await phone(await serve(), true);
    p.relay.leavesOut = true;
    served.silent = true;
    const e = toAlice("late but there");
    await post(p, e);
    await sleep(700);
    expect(h.gateway.store.waitingCallbackBodies()).toMatchObject([{ count: 1 }]);
    served.silent = false;
    // The relay is left alone for a moment, then the next minute's round asks again.
    await waitFor(() => {
      h.gateway.maintenance();
      return p.rang().length > 0;
    });
    await settled();
    expect(p.rang()).toEqual([expect.objectContaining({ id: e.id, preview: "late but there" })]);
    expect(await stateOf(p.settings)).toMatchObject({ state: { callback: "callback-verified" } });
  });
});

describe("what the user does while the question is open", () => {
  /** Two phones that wait for the relay's answer: to name the sender, and for the event itself. */
  const asking = async () => {
    const url = await serve();
    const phones = [await phone(url, true), await phone(url, true)] as [Phone, Phone];
    phones[1].relay.leavesOut = true;
    served.holdReqs = () => true;
    const events = [toAlice(), toAlice()] as [NostrEvent, NostrEvent];
    await post(phones[0], events[0]);
    await post(phones[1], events[1]);
    await waitFor(() => served.held.length === 2);
    return phones.map((p, i) => ({ ...p, event: events[i] as NostrEvent }));
  };
  const answered = async () => {
    served.holdReqs = undefined;
    served.releaseHeld();
    await h.gateway.inbox.stop();
  };

  it("a relay that is taken away rings no more, not even for that event", async () => {
    const phones = await asking();
    for (const { settings } of phones) {
      const relays = { attached: false, nip9a: [] };
      const path = `/subscriptions/${settings.id}`;
      expect((await h.nip98(alice, "PATCH", path, { generation: 2, relays })).status).toBe(200);
    }
    await answered();
    expect(h.gateway.store.queueDepth()).toBe(0);
    expect(phones.map((p) => p.rang())).toEqual([[], []]);
    await h.restart(on);
  });

  it("a new address at the push service gets the event once it is confirmed", async () => {
    const phones = await asking();
    for (const { name, settings } of phones) {
      h.gateway.store.updateSubscription(settings.id, {
        status: "pending_activation",
        activation_code: name,
      });
    }
    await answered();
    expect(phones.map((p) => p.rang())).toEqual([[], []]);
    await h.restart(on);
    for (const { name, settings, event, rang } of phones) {
      const path = `/subscriptions/${settings.id}/activate`;
      expect((await h.bearer(settings.token, "POST", path, { code: name })).status).toBe(204);
      await waitFor(() => rang().length > 0);
      expect(rang()).toEqual([expect.objectContaining({ id: event.id, from: B })]);
    }
  });
});

describe("the relays that are asked", () => {
  it("what waits for them takes only the room of the one it is for", async () => {
    const url = await serve();
    served.silent = true;
    const urls = Array.from({ length: 10 }, (_, i) => `${url}${i}`);
    const loud = await phone(urls[0] as string, true, {
      nip9a: urls.map((u) => ({ url: u, d: u, refetch: true })),
    });
    const calm = await phone(url, false);
    loud.relay.tries = 1;
    const call = (relay: string, body: object) =>
      loud.relay.post(loud.settings.callbacks[relay] as string, { relay, ...body });
    // Of a call without its event the id is kept, not what else stands there.
    for (const relay of urls) {
      const id = (++n).toString(16).padStart(64, "0");
      expect(await call(relay, { id, padding: "x".repeat(250_000) })).toBe(200);
    }
    // Events that are as large do wait: a megabyte of them, whatever the number of relays.
    const large = [];
    for (const relay of urls) {
      const e = toAlice("x".repeat(200_000));
      large.push(await call(relay, { id: e.id, event: e }));
    }
    expect(large).toEqual([...Array(5).fill(200), ...Array(5).fill(503)]);
    const e = toAlice();
    await calm.relay.publish(e);
    await waitFor(() => calm.rang().length === 1);
    expect(calm.relay.answers).toEqual([200]);
    await h.bearer(loud.settings.token, "DELETE", `/subscriptions/${loud.settings.id}`);
  });

  it("one that says nothing costs one wait, not one for each event", async () => {
    await h.restart({ ...on, timing: { ...quick, anonymousLingerMs: 30_000 } });
    const p = await phone(await serve(), true);
    served.silent = true;
    const events = Array.from({ length: 10 }, () => toAlice());
    const start = Date.now();
    await post(p, ...events);
    await settled();
    expect(Date.now() - start).toBeLessThan(2000);
    expect(p.rang()).toHaveLength(10);
    expect(JSON.stringify(p.rang())).not.toContain('"from"');
    await waitFor(() => served.openConnections === 0, 2000, "hung up");
  });

  it("somebody whose address is flooded holds up nobody else at the same relay", async () => {
    await h.restart(on);
    const url = await serve();
    const [loud, calm] = [await phone(url, true), await phone(url, true)];
    served.eoseDelayMs = 50;
    // Each needs an answer of its own, and none of them is public: the relay takes its time.
    await post(loud, ...Array.from({ length: 40 }, () => toAlice("x", [["acl", A]])));
    const e = toAlice();
    await post(calm, e);
    await waitFor(() => calm.rang().length === 1);
    expect(calm.rang()[0]).toMatchObject({ id: e.id, from: B });
    expect(loud.rang().length).toBeLessThan(40);
    await settled();
    expect(loud.rang()).toHaveLength(40);
  });

  it("one post for many phones is one question, and the connection goes soon after", async () => {
    await h.restart({ ...on, timing: quick });
    const url = await serve();
    const phones: Phone[] = [];
    for (let i = 0; i < 12; i++) {
      phones.push(await phone(url, true));
    }
    const e = toAlice("to all of them");
    served.store(e);
    served.eoseDelayMs = 50;
    await Promise.all(phones.map((p) => p.relay.publish(e)));
    await settled();
    for (const p of phones) {
      expect(p.rang()).toEqual([expect.objectContaining({ from: B, preview: "to all of them" })]);
    }
    expect([served.connections, served.reqs.length]).toEqual([1, 1]);
    await waitFor(() => served.openConnections === 0, 2000, "closed");
    // It is opened again for the next one.
    const next = toAlice();
    await post(phones[0] as Phone, next);
    await settled();
    expect(served.connections).toBe(2);
    expect(phones[0]?.rang().at(-1)).toMatchObject({ id: next.id, from: B });
  });

  it("a private address is never knocked at, also where attached relays may have one", async () => {
    await h.restart(on);
    const p = await phone(await serve(), true);
    // `ALLOW_PRIVATE_RELAYS` alone: that is for the operator's relays, and this one a user named.
    await h.restart({ ...on, allowInsecureEndpoints: false, allowPrivateRelays: true });
    await h.gateway.sender.stop();
    const [e, left] = [toAlice(), toAlice()];
    await post(p, e);
    p.relay.leavesOut = true;
    await post(p, left);
    await waitFor(() => h.gateway.store.waitingCallbackBodies().length === 0);
    const queued = h.gateway.store.db.prepare("SELECT payload FROM queue").all();
    expect(queued.map((q) => JSON.parse(q.payload as string).id)).toEqual([e.id]);
    expect(JSON.stringify(queued)).not.toContain("from");
    expect(served.connections).toBe(0);
    expect(await stateOf(p.settings)).toMatchObject({ state: { callback: "callback-degraded" } });
    expect(h.logs.join("\n")).not.toContain(`:${served.port}`);
    await h.restart(on);
  });

  it("twenty at once at most; one that is idle makes room", async () => {
    const url = await serve();
    served.holdReqs = () => true;
    const e = toAlice();
    served.store(e);
    const asker = new Asker({
      timeoutMs: 3000,
      lingerMs: 30_000,
      concurrency: 4,
      allowPrivate: true,
    });
    const first = Array.from({ length: MAX_ASKED }, (_, i) => asker.isPublic(`${url}${i}`, e.id));
    await waitFor(() => served.held.length === MAX_ASKED);
    expect(await asker.isPublic(`${url}more`, e.id)).toBe(false);
    expect(served.openConnections).toBe(MAX_ASKED);
    served.holdReqs = undefined;
    served.releaseHeld();
    expect(await Promise.all(first)).toEqual(Array(MAX_ASKED).fill(true));
    expect(await asker.isPublic(`${url}more`, e.id)).toBe(true);
    await waitFor(() => served.openConnections === MAX_ASKED);
    asker.stop();
    await waitFor(() => served.openConnections === 0, 2000, "all closed");
  });

  it("one that floods the connection is hung up on, and the push goes out", async () => {
    await serve();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let sent = 0;
    let closed = false;
    wss.on("connection", (ws) => {
      ws.on("close", () => {
        closed = true;
      });
      const more = () => {
        if (ws.readyState === ws.OPEN && sent < 200) {
          sent++;
          ws.send(JSON.stringify(["NOTICE", "x".repeat(100_000)]), more);
        }
      };
      ws.on("message", more);
    });
    await waitFor(() => wss.address() !== null);
    const { port } = wss.address() as { port: number };
    const p = await phone(`ws://127.0.0.1:${port}/`, true);
    const e = toAlice();
    const start = Date.now();
    await p.relay.publish(e);
    await settled();
    expect(Date.now() - start).toBeLessThan(2500);
    expect(p.rang()).toHaveLength(1);
    await waitFor(() => closed);
    expect(sent).toBeLessThan(200);
    wss.close();
  });

  it("nothing of it stands in a log", () => {
    const said = `${h.logs.join("\n")}\n${h.gateway.metricsText()}`;
    expect(said).not.toMatch(/9a\/[A-Za-z0-9_-]{43}|good morning|fetched|late but there/);
    expect(said).not.toContain(A);
  });
});
