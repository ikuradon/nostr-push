/** What relays post to NIP-9A callbacks (GUIDE §1.5), end to end: stored first, told once. */
import { readFileSync } from "node:fs";
import { type NostrEvent, type Settings, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CallingRelay, registration } from "./support/calling-relay.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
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

interface Phone {
  name: string;
  settings: Settings & { token: string };
  /** The relay that calls it, and the address it calls. */
  relay: CallingRelay;
  callback: string;
  /** The ids it rang for, sorted: pushes are sent side by side. */
  rang(): string[];
}
const ids = (...events: NostrEvent[]) => events.map((e) => e.id).sort();

let n = 0;
/** A new phone of alice's, registered at a relay that calls. */
const phone = async (url = R1, extra: Record<string, unknown> = {}): Promise<Phone> => {
  const name = `phone-${++n}`;
  const settings = await h.subscribe(alice, await h.push.device(name), {
    preferences: { categories: ["dm", "reply", "mention", "reaction"], public_mute_list: false },
    relays: { attached: false, nip9a: [{ url, d: name }], ...extra },
  });
  const callback = settings.callbacks[url] as string;
  const relay = new CallingRelay(url, here);
  expect((await relay.take(registration(alice, A, url, name, callback))).ok).toBe(true);
  return {
    name,
    settings,
    relay,
    callback,
    rang: () =>
      h.push
        .for(name)
        .map((p) => p.id as string)
        .sort(),
  };
};

const toAlice = (content = "hello", tags: string[][] = []): NostrEvent =>
  note(bob, [["p", A], ["nr", String(++n)], ...tags], content);

const waiting = () =>
  h.gateway.store.db.prepare("SELECT COUNT(*) AS n FROM callback_bodies").get()?.n as number;
/** Everything stored is worked off and sent. */
const settled = () =>
  waitFor(() => waiting() === 0 && h.gateway.store.queueDepth() === 0, 8000, "an empty inbox");
const dropped = (reason: string) =>
  h.gateway.metrics.get("nostr_push_callback_bodies_dropped_total", { reason });

describe("a relay that calls", () => {
  it("what it posts rings, in order, without a name or text", async () => {
    const p = await phone();
    const events = [toAlice("one"), toAlice("two", [["-"]]), toAlice("three")];
    await p.relay.publish(...events);
    await settled();
    expect(p.relay.answers).toEqual([200, 200, 200]);
    expect(p.rang()).toEqual(ids(...events));
    const judged = h.gateway.store.db
      .prepare("SELECT event_id FROM seen WHERE sub_id = ? ORDER BY rowid")
      .all(p.settings.id);
    expect(judged.map((e) => e.event_id)).toEqual(events.map((e) => e.id));
    expect(h.push.for(p.name).find((x) => x.id === events[0]?.id)).toEqual({
      v: 1,
      to: A,
      sub: p.settings.id,
      id: events[0]?.id,
      relay: R1,
      kind: 1,
      category: "mention",
      created_at: events[0]?.created_at,
    });
  });

  it("a closed message rings, however old its date", async () => {
    const p = await phone();
    const wrap = note(carol, [["p", A]], "closed", unixNow() - 86400, 1059);
    await p.relay.publish(wrap);
    // Another event is not told when it comes more than an hour late.
    h.gateway.store.updateSubscription(p.settings.id, { created_at: unixNow() - 86400 });
    const stale = () =>
      h.gateway.metrics.get("nostr_push_events_evaluated_total", { outcome: "stale" });
    const before = stale();
    const [late, fine] = [7300, 3000].map((s) => note(bob, [["p", A]], "hello", unixNow() - s));
    await p.relay.publish(late as NostrEvent, fine as NostrEvent);
    await settled();
    expect(p.rang()).toEqual(ids(wrap, fine as NostrEvent));
    expect(stale() - before).toBe(1);
  });

  it("one event rings once: sent twice, sent again after an answer that got lost, or watched too", async () => {
    const p = await phone(h.relay.url, { attached: true });
    await h.ready();
    const twice = toAlice();
    const body = { id: twice.id, relay: h.relay.url, event: twice };
    const both = await Promise.all([
      p.relay.post(p.callback, body),
      p.relay.post(p.callback, body),
    ]);
    expect(both).toEqual([200, 200]);
    await settled();
    expect(await p.relay.post(p.callback, body)).toBe(200);

    const [watchedFirst, calledFirst] = [toAlice(), toAlice()] as [NostrEvent, NostrEvent];
    h.relay.publish(watchedFirst);
    await waitFor(() => p.rang().includes(watchedFirst.id));
    await p.relay.publish(watchedFirst, calledFirst);
    await waitFor(() => p.rang().includes(calledFirst.id));
    h.relay.publish(calledFirst);
    const last = toAlice();
    h.relay.publish(last);
    await waitFor(() => p.rang().includes(last.id));
    await settled();
    expect(p.rang()).toEqual(ids(twice, watchedFirst, calledFirst, last));
  });

  it("events that are forged, somebody else's or another relay's do not ring", async () => {
    const p = await phone();
    const fine = toAlice();
    const invalid = dropped("invalid");
    const other = dropped("other_relay");
    const post = (id: string, event: unknown, relay = R1) =>
      p.relay.post(p.callback, { id, relay, event });
    expect(
      await Promise.all([
        post(fine.id, { ...fine, content: "changed" }),
        post(fine.id, { ...fine, sig: "0".repeat(128) }),
        post(fine.id, toAlice()),
        post(fine.id, "text"),
        post(fine.id, undefined),
        post(fine.id, fine, R2),
        post(fine.id, fine, "no address"),
      ]),
    ).toEqual(Array(7).fill(200));
    // Genuine ones: to somebody else, and alice's own.
    for (const e of [note(bob, [["p", TEST_PUBKEYS.carol]]), note(alice, [["p", A]])]) {
      expect(await post(e.id, e)).toBe(200);
    }
    await settled();
    expect(p.rang()).toEqual([]);
    expect([dropped("invalid") - invalid, dropped("other_relay") - other]).toEqual([4, 2]);
    // None of it stands in the way of the real one, and the relay may spell its name as it likes.
    expect(await post(fine.id, fine, "WSS://One.example.com:443")).toBe(200);
    await settled();
    expect(p.rang()).toEqual([fine.id]);
  });

  it("no NIP-9A body is 400, five megabytes are 413 and cost the relay nothing else", async () => {
    const p = await phone();
    p.relay.tries = 1;
    for (const body of ["text", null, [], {}, { id: "abc", relay: R1 }, { id: "a".repeat(64) }]) {
      expect(await p.relay.post(p.callback, body)).toBe(400);
    }
    const huge = { id: "a".repeat(64), relay: R1, event: "x".repeat(5_000_000) };
    expect(await p.relay.post(p.callback, huge)).toBe(413);
    // An address nobody has: 404, whatever comes with it.
    expect(await p.relay.post(`${p.callback}x`, huge)).toBe(404);
    const e = toAlice();
    await p.relay.publish(e);
    await settled();
    expect(p.rang()).toEqual([e.id]);
  });

  it("a flood at one address is slowed there and holds up no other", async () => {
    const [loud, calm] = [await phone(), await phone(R2)];
    loud.relay.tries = 1;
    loud.relay.times = 150;
    loud.relay.forge = (e) => ({ ...e, content: "forged" });
    await loud.relay.publish(toAlice());
    const { answers } = loud.relay;
    expect(answers.slice(0, 120)).toEqual(Array(120).fill(200));
    expect(answers).toContain(429);
    // One more is let through each second: it may just be this one.
    const refused = await waitFor(async () => {
      const r = await fetch(here(loud.callback), { method: "POST", body: "{}" });
      return r.status === 429 && r;
    });
    expect(refused.headers.get("retry-after")).toBe("10");
    const e = toAlice();
    await calm.relay.publish(e);
    await settled();
    expect(calm.rang()).toEqual([e.id]);
  });
});

describe("a stored body", () => {
  it("is told after a restart, and leaves nothing behind", async () => {
    const p = await phone();
    // As if the gateway died right after its answers.
    await h.gateway.inbox.stop();
    const events = [toAlice("a very private sentence"), toAlice()];
    await p.relay.publish(...events);
    expect(p.relay.answers).toEqual([200, 200]);
    expect([waiting(), p.rang()]).toEqual([2, []]);
    await h.restart(on, { now });
    await settled();
    expect(p.rang()).toEqual(ids(...events));
    h.gateway.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(readFileSync(h.dbPath, "latin1")).not.toContain("a very private sentence");
  });

  it("goes with its subscription, and with its relay", async () => {
    const [first, second] = [await phone(), await phone()];
    await h.gateway.inbox.stop();
    for (const p of [first, second]) {
      await p.relay.publish(toAlice());
    }
    expect(waiting()).toBe(2);
    await h.bearer(first.settings.token, "DELETE", `/subscriptions/${first.settings.id}`);
    await h.nip98(alice, "PATCH", `/subscriptions/${second.settings.id}`, {
      generation: 2,
      relays: {},
    });
    expect(waiting()).toBe(0);
    // The relays hear of it with the next event and forget the registration.
    for (const p of [first, second]) {
      await p.relay.publish(toAlice());
      expect(p.relay.registrations.size).toBe(0);
    }
    await h.restart(on, { now });
  });

  it("waits while a new address at the push service is not confirmed, and rings there", async () => {
    const p = await phone();
    const name = `${p.name}-moved`;
    const { id, token } = p.settings;
    const [before, meanwhile] = [toAlice(), toAlice()] as [NostrEvent, NostrEvent];
    // Accepted, and not judged yet when the browser changes the address.
    await h.gateway.inbox.stop();
    await p.relay.publish(before);
    // Without `PUSH_ORIGINS` the gateway pushes a code there first, which the client sends back.
    h.gateway.config.pushOrigins = undefined;
    const { endpoint, keys } = await h.push.device(name);
    const moved = await h.bearer(token, "PUT", `/subscriptions/${id}/endpoint`, {
      endpoint,
      keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(moved.body?.status).toBe("pending_activation");
    await h.restart(on, { now });
    await p.relay.publish(meanwhile);
    expect(p.relay.answers).toEqual([200, 200]);
    h.gateway.maintenance();
    const [{ activation } = {}] = await waitFor(() => {
      const pushes = h.push.for(name);
      return pushes.length > 0 && pushes;
    });
    expect(h.push.for(name)).toHaveLength(1);
    await h.bearer(token, "POST", `/subscriptions/${id}/activate`, { code: activation });
    await waitFor(() => h.push.for(name).length === 3);
    await settled();
    const rang = h.push.for(name).flatMap((x) => (x.id ? [x.id as string] : []));
    expect(rang.sort()).toEqual(ids(before, meanwhile));
  });

  it("is not told after an hour: the time shows as a gap", async () => {
    const p = await phone();
    await h.gateway.inbox.stop();
    await p.relay.publish(toAlice());
    const at = now();
    ahead = 3600;
    await h.restart(on, { now });
    expect(waiting()).toBe(0);
    const r = await h.bearer(p.settings.token, "GET", `/subscriptions/${p.settings.id}/relays`);
    const gap = r.body?.gap as { from: number; until: number };
    expect(Math.abs(gap.from - at)).toBeLessThanOrEqual(2);
    expect(gap.until - gap.from).toBeGreaterThanOrEqual(3598);
    expect([p.rang(), dropped("too_old")]).toEqual([[], 1]);
  });

  it("a fault keeps it for the next minute, and the others go on", async () => {
    const p = await phone();
    const { intake } = h.gateway;
    const process = intake.process.bind(intake);
    const [first, second] = [toAlice(), toAlice()] as [NostrEvent, NostrEvent];
    intake.process = async (ctx, e) => {
      if (e.id === first.id) {
        throw new Error("database is locked");
      }
      return process(ctx, e);
    };
    await p.relay.publish(first, second);
    await waitFor(() => p.rang().length === 1 && waiting() === 1);
    expect(p.rang()).toEqual([second.id]);
    intake.process = process;
    h.gateway.maintenance();
    await settled();
    expect(p.rang()).toEqual(ids(first, second));
  });

  it("nothing is stored for a phone that is gone", async () => {
    const p = await phone();
    h.gateway.store.updateSubscription(p.settings.id, { status: "gone" });
    await h.gateway.inbox.stop();
    await p.relay.publish(toAlice());
    expect([p.relay.answers, waiting()]).toEqual([[200], 0]);
    await h.restart(on, { now });
  });

  it("a full disk answers 503, and the relay's next try rings", async () => {
    const p = await phone();
    p.relay.tries = 100;
    const { db } = h.gateway.store;
    const limit = (pages: number) => db.exec(`PRAGMA max_page_count = ${pages}`);
    db.exec("VACUUM");
    limit(1); // SQLite makes that the size it has.
    const e = toAlice("x".repeat(100_000));
    const sent = p.relay.publish(e);
    await waitFor(() => p.relay.answers.length >= 2);
    limit(1_000_000);
    await sent;
    await settled();
    expect(p.relay.answers.slice(0, 2)).toEqual([503, 503]);
    expect(p.relay.answers.at(-1)).toBe(200);
    expect(p.rang()).toEqual([e.id]);
  });

  it("nothing of a body or its address stands in a log", () => {
    const said = `${h.logs.join("\n")}\n${h.gateway.metricsText()}`;
    expect(said).toContain("callback body not stored");
    expect(said).not.toMatch(/9a\/[A-Za-z0-9_-]{43}|private sentence|one\.example|x{20}/);
    expect(said).not.toContain(A);
  });
});
