/** How the gateway behaves at relays that did not ask for it, and what strangers can do (GUIDE §1.14). */
import type { LookupAddress } from "node:dns";
import { createServer } from "node:net";
import { generateSecretKey, getPublicKey, unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RelayConnection } from "../src/relay/connection.ts";
import { type Harness, note, sleep, waitFor } from "./support/harness.ts";
import { mention, on, outsideWorld, type Person } from "./support/outside.ts";
import type { TestRelay } from "./support/relay.ts";

/** Names of the web and where they lead, one answer after the other. */
const names = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:dns", async (original) => {
  const dns = await original<typeof import("node:dns")>();
  const lookup = (
    name: string,
    options: object,
    done: (e: Error | null, addresses: LookupAddress[]) => void,
  ) => {
    const address = names.get(name)?.shift();
    if (address === undefined) {
      dns.lookup(name, options as never, done as never);
    } else if (address === "") {
      done(new Error("not found"), []);
    } else {
      done(null, [{ address, family: 4 }]);
    }
  };
  return { ...dns, lookup };
});

const { bob } = TEST_SECRET_KEYS;
const CONTACT = "mailto:admin@example.com";

const world = outsideWorld();
const { relay, person, diagnostics, at, covered, told } = world;
let h: Harness;
/** Seconds the gateway's clock is ahead. */
let later: number;
const opts = { now: () => unixNow() + later };
beforeEach(() => {
  h = world.h;
  later = 0;
});

const publicAt = async (p: Person, r: TestRelay | string) => {
  const { state, message } = (await at(p, r)) ?? {};
  return [state?.public, message];
};

describe("who asks", () => {
  it("stands in every request, and the page at the origin says the rest", async () => {
    const [r, own] = [await relay(), h.relay];
    await h.start(on({ attachedRelays: [own.url], name: "Push <of> Example" }));
    const anna = await person([r], { relays: { attached: true, nip65_read: true } });
    await covered(anna, r);
    await waitFor(() => own.agents.length > 0 && own.nip11Requests.length > 0);
    const agent = `nostr-push-gateway/0.1.0 (+https://push.example.com; ${CONTACT})`;
    const agents = [r, own].flatMap((x) => [...x.agents, ...x.nip11Requests.map((q) => q.agent)]);
    expect(new Set(agents)).toEqual(new Set([agent]));

    const page = await fetch(`http://127.0.0.1:${h.gateway.port}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    const text = await page.text();
    expect(text).toContain(`<a href="${CONTACT}">`);
    expect(text).toContain(agent);
    expect(text).toContain("<h1>Push &#60;of&#62; Example</h1>");
  });

  it("is not said by a gateway that reads its own relays only, which has no page either", async () => {
    await h.start();
    await h.ready();
    expect(h.relay.agents).toEqual([undefined, undefined]);
    expect(h.relay.nip11Requests[0]?.agent).toBeUndefined();
    expect((await fetch(`http://127.0.0.1:${h.gateway.port}/`)).status).toBe(404);
  });
});

describe("a relay that refuses", () => {
  it.each<[string, Partial<TestRelay>, number, string]>([
    ["HTTP 403", { refuse: { status: 403 } }, 30, "HTTP 403"],
    ["HTTP 429 and Retry-After", { refuse: { status: 429, retryAfter: "600" } }, 600, "HTTP 429"],
    ["HTTP 503 and Retry-After", { refuse: { status: 503, retryAfter: "90" } }, 90, "HTTP 503"],
    ["close code 1008", { closeWith: 1008 }, 30, "not you"],
    ["close code 1013", { closeWith: 1013 }, 30, "not you"],
  ])("with %s is asked again when it is time, not earlier", async (_, no, seconds, says) => {
    const r = await relay();
    await h.start(on(), opts);
    const anna = await person([r]);
    await covered(anna, r);
    // It is a relay, and does not want us any longer.
    Object.assign(r, no);
    r.dropConnections();
    await waitFor(() => r.agents.length === 2);
    const [state, message] = await waitFor(async () => {
      const s = await publicAt(anna, r);
      return s[0] === "rejected" && s;
    });
    expect([state, message]).toEqual(["rejected", expect.stringContaining(says)]);
    later = seconds - 2;
    await sleep(600);
    expect(r.agents).toHaveLength(2);
    later = seconds * 1.25 + 1;
    await waitFor(() => r.agents.length === 3);
    await sleep(200);
    r.refuse = undefined;
    r.closeWith = undefined;
    // Twice as long the second time, and never less than what it said.
    const next = Math.max(60, seconds);
    later += next - 2;
    await sleep(600);
    expect(r.agents).toHaveLength(3);
    later += next / 4 + 3;
    await covered(anna, r);
  });

  it("everything is left, and so is one that says it in a notice", async () => {
    for (const no of [
      (r: TestRelay) => r.closeSubs("ra:", "blocked: not you"),
      (r: TestRelay) => {
        r.closeSubs("ra:", "error: closing");
        r.notice("You are blocked.");
      },
    ]) {
      later = 0;
      const r = await relay();
      await h.start(on(), opts);
      const anna = await person([r]);
      await covered(anna, r);
      no(r);
      await waitFor(() => r.openConnections === 0);
      expect((await publicAt(anna, r))[0]).toBe("rejected");
      later = 28;
      await sleep(600);
      expect(r.connections).toBe(1);
      later = 40;
      await covered(anna, r);
      expect(r.connections).toBe(2);
      await h.gateway.stop();
    }
  });
});

describe("a relay that is not for us", () => {
  it.each(["auth_required", "payment_required"])(
    "says %s and is not connected to",
    async (field) => {
      const r = await relay();
      r.nip11 = { limitation: { [field]: true } };
      await h.start(on(), opts);
      const anna = await person([r]);
      await waitFor(async () => (await publicAt(anna, r))[0] === "auth-required");
      expect((await publicAt(anna, r))[1]).toContain(field);
      expect(r.agents).toHaveLength(0);
      // Looked at again a day later.
      r.nip11 = {};
      later = 86400 * 1.25 + 1;
      await covered(anna, r);
    },
  );

  it("closes every question for posts with auth-required: and is left for a day", async () => {
    const r = await relay();
    r.authRequiredForAll = true;
    await h.start(on(), opts);
    const anna = await person([r]);
    await waitFor(() => r.connections === 1 && r.openConnections === 0);
    expect(await publicAt(anna, r)).toEqual([
      "auth-required",
      "auth-required: this relay serves members only",
    ]);
    later = 86000;
    await sleep(600);
    expect(r.connections).toBe(1);
    expect(r.auths).toBe(0);
  });

  it("was left out by the operator, and is never asked, whoever names it", async () => {
    const [blocked, other] = [await relay(), await relay()];
    // By address with a path, since every relay is on one host here.
    const url = `${blocked.url}team`;
    await h.start(on({ blockedRelays: [url], acceptNip9a: true }));
    const people: Person[] = [];
    for (let i = 0; i < 50; i++) {
      people.push(await person(i === 0 ? [url, other] : [url]));
    }
    await covered(people[0] as Person, other);
    await sleep(300);
    expect([blocked.agents.length, blocked.nip11Requests.length]).toEqual([0, 0]);
    expect(await at(people[49] as Person, url)).toEqual({
      url,
      sources: ["nip65_read"],
      state: { public: "not-covered" },
      message: "this relay does not want to be watched",
    });
    // Nor for a single event, when it calls for somebody.
    expect(await h.gateway.asker.isPublic(url, "ab".repeat(32))).toBe(false);
    expect(blocked.agents).toHaveLength(0);
  });
});

describe("other people's doors", () => {
  it("five connections go to one host, whatever is behind it, and a sixth when one is free", async () => {
    const six = await Promise.all(Array.from({ length: 6 }, relay));
    await h.start(on({ guest: { connectionsPerHost: 5 } }), opts);
    const people: Person[] = [];
    for (const r of six) {
      people.push(await person([r]));
    }
    const last = [people[5] as Person, six[5] as TestRelay] as const;
    await waitFor(async () => (await publicAt(...last))[0] === "not-covered");
    expect((await publicAt(...last))[1]).toBe("this server has enough connections to this host");
    expect(six.map((r) => r.connections)).toEqual([1, 1, 1, 1, 1, 0]);
    const first = people[0] as Person;
    await h.bearer(first.token, "DELETE", `/subscriptions/${first.id}`);
    // The gateway keeps a relay a while after the last one who wanted it.
    await sleep(500);
    later = 700;
    await waitFor(() => six[0]?.openConnections === 0);
    later = 800;
    await covered(...last);
  });

  it("a name is looked up at each connection, and refused once it leads into a private network", async () => {
    let knocks = 0;
    const inside = createServer((s) => {
      knocks++;
      s.destroy();
    });
    await new Promise<void>((resolve) => inside.listen(0, "127.0.0.1", resolve));
    const { port } = inside.address() as { port: number };
    // It passed the check when the user's list came, and had no address yet.
    names.set("relay.example.com", ["", "127.0.0.1"]);
    const nothing = () => {};
    const conn = new RelayConnection(
      { url: `wss://relay.example.com:${port}/`, label: "anon" },
      {
        onOpen: nothing,
        onReady: nothing,
        onAuthFailed: nothing,
        onEvent: nothing,
        onEose: nothing,
        onClosed: nothing,
        onDisconnect: nothing,
      },
    );
    conn.start();
    await waitFor(() => conn.refused !== null);
    conn.stop();
    inside.close();
    expect([conn.refused, names.get("relay.example.com"), knocks]).toEqual([
      "private relay address",
      [],
      0,
    ]);
  });

  it("few unknown names are tried in an hour, and those relays that answered before do not count", async () => {
    const [a, b] = [await relay(), await relay()];
    const over = on({ guest: { newRelaysPerHour: 1 } });
    await h.start(over, opts);
    const anna = await person([a, b]);
    await waitFor(() => a.connections + b.connections === 1);
    const [open, waits] = a.connections === 1 ? [a, b] : [b, a];
    expect(await publicAt(anna, waits)).toEqual([
      "not-covered",
      "this server tries only a few new relays an hour, and this one has to wait",
    ]);
    expect(waits.connections).toBe(0);
    await covered(anna, open);
    await h.restart(over, opts);
    await covered(anna, open);
    await covered(anna, waits);
  });

  it("an address without a relay gives its place back after three attempts", async () => {
    const [gone, r] = [await relay(), await relay()];
    const { url } = gone;
    await gone.stop();
    await h.start(on({ maxExternalRelays: 1 }), opts);
    const anna = await person([url]);
    await sleep(300);
    const ben = await person([r]);
    await waitFor(async () => (await publicAt(ben, r))[0] === "not-covered");
    for (const at of [40, 120]) {
      later = at;
      await sleep(600);
    }
    await covered(ben, r);
    expect(await publicAt(anna, url)).toEqual([
      "not-covered",
      "nothing at this address answers like a relay; this server tries it once a day",
    ]);
  });
});

describe("who may register", () => {
  const create = async (sk: Uint8Array, device: string) => {
    const d = await h.push.device(device);
    return h.nip98(sk, "POST", "/subscriptions", {
      endpoint: d.endpoint,
      keys: d.keys,
      vapid_public_key: h.vapid.publicKey,
    });
  };

  it("ten an hour from one network, with whatever keys; the devices that are there come back freely", async () => {
    await h.start(on({ createsPerHour: { perClient: 10 } }));
    const first = generateSecretKey();
    expect((await create(first, "d0")).status).toBe(201);
    for (let i = 1; i < 10; i++) {
      expect((await create(generateSecretKey(), `d${i}`)).status).toBe(201);
    }
    const refused = await create(generateSecretKey(), "d10");
    expect([refused.status, refused.body?.error]).toEqual([429, "rate"]);
    expect(refused.headers.get("retry-after")).toBe("360");
    expect((await create(first, "d0")).status).toBe(200);
  });

  it("so many an hour for one push service, whoever brings them", async () => {
    await h.start(on({ createsPerHour: { perPushOrigin: 2 } }));
    const statuses = [];
    for (const d of ["a", "b", "c"]) {
      statuses.push((await create(generateSecretKey(), d)).status);
    }
    expect(statuses).toEqual([201, 201, 429]);
  });
});

describe("what a relay pours in", () => {
  it("what nobody asked for costs no check of a signature", async () => {
    const r = await relay();
    await h.start(on());
    const anna = await person([r]);
    await covered(anna, r);
    const stranger = { pk: getPublicKey(generateSecretKey()) };
    r.force(mention(stranger));
    r.force(note(bob, [["p", anna.pk]], "a kind nobody asked for", unixNow(), 9));
    r.force(mention(anna, "x".repeat(257 * 1024)));
    const real = mention(anna);
    r.publish(real);
    await waitFor(() => told(anna).length === 1);
    expect(told(anna)).toEqual([real.id]);
    expect(h.gateway.verifier.checks).toBe(1);
    const text = h.gateway.metricsText();
    expect(text).toContain('nostr_push_outside_events_dropped_total{reason="unasked"} 2');
    expect(text).toContain('nostr_push_outside_events_dropped_total{reason="too_long"} 1');
    expect(text).toContain("nostr_push_outside_events_received_total 3");
  });

  it("a flood of forged events is held back, then left, and another relay stays quick", async () => {
    const [bad, good] = [await relay(), await relay()];
    await h.start(on({ guest: { floodSeconds: 2 } }));
    const [anna, ben] = [await person([bad]), await person([good])];
    await covered(anna, bad);
    await covered(ben, good);
    const real = mention(anna);
    let sent = 0;
    const flood = setInterval(() => {
      for (let i = 0; i < 50; i++) {
        bad.force({ ...real, id: (sent++).toString(16).padStart(64, "0") });
      }
    }, 10);
    const took: number[] = [];
    try {
      while (bad.openConnections > 0 && took.length < 400) {
        const e = mention(ben, `quick ${took.length}`);
        const from = performance.now();
        good.publish(e);
        await waitFor(() => told(ben).includes(e.id));
        took.push(performance.now() - from);
        await sleep(20);
      }
    } finally {
      clearInterval(flood);
    }
    await waitFor(async () => (await publicAt(anna, bad))[0] === "not-covered");
    expect((await publicAt(anna, bad))[1]).toBe("this relay sends more than this server takes");
    expect(took.length).toBeGreaterThan(5);
    // Of the flood only as much was looked at as the relay may bring.
    expect(sent).toBeGreaterThan(2000);
    expect(h.gateway.verifier.checks).toBeLessThan(1000 + took.length);
    expect(Math.max(...took)).toBeLessThan(1000);
    expect((await publicAt(ben, good))[0]).toBe("caught-up");
  });

  it("a thousand reactions on two relays: each checked once, a summary, and nobody else waits", async () => {
    const [good, ...both] = [await relay(), await relay(), await relay()] as [
      TestRelay,
      ...TestRelay[],
    ];
    const over = on({ timing: { burstLimit: 3, burstWindowSeconds: 60 } });
    await h.start(over, opts);
    const preferences = { categories: ["reaction"], public_mute_list: false };
    const anna = await person(both, { preferences });
    const ben = await person([good]);
    for (const r of both) {
      await covered(anna, r);
    }
    await covered(ben, good);
    await h.gateway.stop();
    for (let i = 0; i < 1000; i++) {
      const tags = [
        ["e", "ab".repeat(32)],
        ["p", anna.pk],
      ];
      const like = note(bob, tags, `+${i}`, unixNow(), 7);
      for (const r of both) {
        r.store(like);
      }
    }
    good.store(mention(ben));
    await h.start(over, opts);
    const { verifier } = h.gateway;
    await waitFor(() => told(ben).length === 1);
    expect(verifier.checks).toBeLessThan(900);
    const counted = 'nostr_push_events_evaluated_total{outcome="coalesced"} 997';
    await waitFor(() => h.gateway.metricsText().includes(counted));
    later = 61;
    await waitFor(() => told(anna).length === 4);
    expect(verifier.checks).toBe(1001);
    expect(h.push.for(anna.device)[3]).toMatchObject({ wake: true, count: 997 });
  });
});

describe("what is written down", () => {
  it("a whole run leaves no key, no address, no handle and no user's relay in log and metrics", async () => {
    const [own, common] = [await relay(), await relay()];
    await h.start(on({ fallbackRelays: [common.url], trustProxy: true }), opts);
    const anna = await person([own], { relays: { nip65_read: true, fallback: true } });
    await covered(anna, own);
    await covered(anna, common);
    const seen = mention(anna);
    own.publish(seen);
    await waitFor(() => told(anna).length === 1);
    // Relays that quote whom they were asked about.
    for (const r of [own, common]) {
      r.closeSubs("ra:", `restricted: no questions about ${anna.pk} from 198.51.100.7`);
      await waitFor(() => r.openConnections === 0);
    }
    later = 40;
    await covered(anna, own);
    await h.nip98(anna.sk, "PATCH", `/subscriptions/${anna.id}`, {
      generation: 2,
      relays: { nip65_read: true },
    });
    h.push.status.set(anna.device, 410);
    own.publish(mention(anna, "to a phone that is gone"));
    await waitFor(() => h.logs.some((l) => l.includes("subscription gone")));
    await h.bearer(anna.token, "DELETE", `/subscriptions/${anna.id}`);
    const all = `${h.logs.join("\n")}\n${h.gateway.metricsText()}`;
    const device = await h.push.device(anna.device);
    for (const secret of [
      anna.pk,
      anna.token,
      seen.id,
      new URL(device.endpoint).pathname,
      own.url,
      `:${own.port}`,
      "198.51.100.7",
    ]) {
      expect(all).not.toContain(secret);
    }
    for (const line of h.logs) {
      const fields = JSON.parse(line) as Record<string, unknown>;
      expect("relay" in fields && ("sub" in fields || "user" in fields), line).toBe(false);
    }
  });

  it("health counts outside relays beside its answer, which stays 200 when all are gone", async () => {
    const [a, b] = [await relay(), await relay()];
    await h.start(on());
    const anna = await person([a, b]);
    await covered(anna, a);
    await covered(anna, b);
    const health = async () => {
      const res = await fetch(`http://127.0.0.1:${h.gateway.port}/healthz`);
      return [res.status, ((await res.json()) as { detail: { outside: unknown } }).detail.outside];
    };
    const none = { caught_up: 0, catching_up: 0, disconnected: 0, left_alone: 0, waiting: 0 };
    expect(await health()).toEqual([200, { ...none, caught_up: 2 }]);
    await a.stop();
    b.closeSubs("ra:", "blocked: not you");
    await waitFor(async () => (await diagnostics(anna)).readiness.public === "none");
    await waitFor(() => b.openConnections === 0);
    expect(await health()).toEqual([200, { ...none, disconnected: 1, left_alone: 1 }]);
  });
});
