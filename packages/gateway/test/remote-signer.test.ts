/** The remote signer of a personal gateway (NIP-46, GUIDE §1.15), from its address to its end. */
import { readFileSync } from "node:fs";
import { finalizeEvent, generateSecretKey, getPublicKey, unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";

import { sleep, waitFor } from "./support/harness.ts";
import { mention, on } from "./support/outside.ts";
import { personalWorld, pk, sk } from "./support/person.ts";
import type { TestRelay } from "./support/relay.ts";
import { type Asked, MadeUpRemoteSigner, sealedFor } from "./support/remote-signer.ts";

const { world, relay, membersOnly, diagnostics, told, me, wrap, ...they } = personalWorld();
const { becomes, says, test, questions } = they;

/** Where the signer is asked. */
let line: TestRelay;
let signer: MadeUpRemoteSigner;
/** Seconds that the gateway's clock runs ahead. */
let ahead: number;
beforeEach(async () => {
  line = await relay();
  signer = new MadeUpRemoteSigner(sk);
  ahead = 0;
  await signer.wake(line);
});

const start = (over: ConfigInput = {}) =>
  world.h.start(on({ owner: pk, ...over }), { now: () => unixNow() + ahead });
const quick: ConfigInput = { timing: { signerTimeoutSeconds: 0.2, pairingSeconds: 1 } };
const pairings = () => world.h.gateway.pairings;
const paired = async (over: ConfigInput = {}) => {
  await start(over);
  await pairings().pair(signer.address(line));
};
const failure = (tried: Promise<void>): Promise<string> =>
  tried.then(
    () => "none",
    (e: { reason: string }) => e.reason,
  );
const kept = () => world.h.gateway.store.getPairing(pk);
const methods = (asked: Asked[]) => [...new Set(asked.map((a) => a.method))].sort();
/** What stands in the database, as whoever copies the file reads it. */
const files = () =>
  ["", "-wal"]
    .map((end) => {
      try {
        return readFileSync(`${world.h.dbPath}${end}`, "latin1");
      } catch {
        return "";
      }
    })
    .join("");

describe("pairing by the signer's address", () => {
  it("asks to sign one kind and nothing else, and messages ring", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "auth-required");
    await pairings().pair(signer.address(line));
    await becomes(p, r, "dm", "quiet");
    const message = wrap();
    r.publish(message);
    await waitFor(() => told(p).includes(message.id));
    expect(r.authEvents.map((e) => [e.kind, e.pubkey])).toEqual([[22242, pk]]);

    const [connect] = signer.of("connect");
    expect(connect?.params.slice(0, 3)).toEqual([
      signer.pubkey,
      "a-secret-for-one",
      "sign_event:22242",
    ]);
    expect(JSON.parse(connect?.params[3] as string)).toEqual({
      name: "Nostr Push Gateway",
      url: "https://push.example.com",
    });
    // It would open messages and write as them, if anybody asked.
    await waitFor(() => signer.of("switch_relays").length === 1);
    expect(methods(signer.asked)).toEqual([
      "connect",
      "get_public_key",
      "sign_event",
      "switch_relays",
    ]);
    expect(signer.of("sign_event").map((a) => JSON.parse(a.params[0] as string).kind)).toEqual([
      22242,
    ]);
    expect(new Set(signer.asked.map((a) => a.id)).size).toBe(signer.asked.length);
    expect(pairings().state).toMatchObject({ reachable: true, trying: false });
  });

  it("fails with a signer of somebody else, which is told so, and keeps nothing", async () => {
    const other = new MadeUpRemoteSigner(TEST_SECRET_KEYS.bob);
    await other.wake(line);
    await start(quick);
    expect(await failure(pairings().pair(other.address(line)))).toBe("stranger");
    await waitFor(() => other.clients.size === 0);
    expect([kept(), pairings().state.since]).toEqual([undefined, undefined]);
  });

  it("says why it failed: a used secret, silence, no relay, no address", async () => {
    await start(quick);
    const p = pairings();
    const address = signer.address(line);
    await p.pair(address);
    // Its secret was for one. The pairing there is stays.
    expect(await failure(p.pair(address))).toBe("refused");
    expect(kept()?.signer).toBe(signer.pubkey);
    signer.sleep();
    expect(await failure(p.pair(address))).toBe("silent");
    expect(await failure(p.pair(signer.address("ws://127.0.0.1:9/")))).toBe("unreachable");
    expect(await failure(p.pair(signer.address("https://relay.example.com")))).toBe("relays");
    for (const text of [signer.pubkey, `bunker://${pk.slice(2)}?relay=${line.url}`, "me@x.org"]) {
      expect(await failure(p.pair(text))).toBe("address");
    }
    expect(p.state.since).toBeDefined();
  });

  it("does not go to private addresses or a relay the operator refuses", async () => {
    await start({ allowInsecureEndpoints: false, blockedRelays: ["relay.example.com"] });
    for (const url of ["wss://10.0.0.1/", line.url, "wss://relay.example.com/"]) {
      expect(await failure(pairings().pair(signer.address(url)))).toBe("relays");
    }
  });

  it("is not for a gateway with a key file, or for one that serves everybody", async () => {
    await world.h.start(on());
    expect(await failure(pairings().pair(signer.address(line)))).toBe("not-for-one");
    await world.h.gateway.stop();
    await start();
    world.h.gateway.signIns.set({ pubkey: pk, signIn: async () => null });
    expect(await failure(pairings().pair(signer.address(line)))).toBe("key-file");
    expect(signer.asked).toEqual([]);
  });
});

describe("pairing by an address of the gateway", () => {
  it("takes the signer that knows the secret, once, and nobody else", async () => {
    const r = await relay();
    await start();
    const p = await me([], [r]);
    const { address, paired: done } = pairings().offer([line.url]);
    const url = new URL(address);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      relay: line.url,
      perms: "sign_event:22242",
      name: "Nostr Push Gateway",
      url: "https://push.example.com",
    });
    await waitFor(() => line.openSubs().some((c) => c.subs.some((s) => s.subId === "signer")));
    // Everybody at the relay can see that somebody waits there.
    const thief = new MadeUpRemoteSigner(sk);
    await thief.wake(line);
    for (const result of ["ack", "", null, "0".repeat(32)]) {
      thief.say(url.hostname, { id: "x", result });
    }
    await sleep(100);
    expect(thief.asked).toEqual([]);
    signer.scan(address);
    await done;
    await becomes(p, r, "dm", "quiet");
    thief.scan(address);
    await sleep(100);
    expect([kept()?.signer, thief.asked]).toEqual([signer.pubkey, []]);
  });

  it("the address before it is worth nothing any more, and so is one nobody came for", async () => {
    await start(quick);
    const first = pairings().offer([line.url]);
    const typed = failure(pairings().pair(signer.address("ws://127.0.0.1:9/")));
    const second = pairings().offer([line.url]);
    expect([await failure(first.paired), await typed]).toEqual(["ended", "ended"]);
    expect(pairings().state.trying).toBe(true);
    expect(await failure(second.paired)).toBe("silent");
    signer.scan(first.address);
    signer.scan(second.address);
    await sleep(100);
    expect([signer.asked, pairings().state]).toEqual([
      [],
      { since: undefined, reachable: false, trying: false, page: undefined },
    ]);
  });
});

describe("paired", () => {
  it("is paired as before after a restart, and is asked only for what needs a new sign-in", async () => {
    const [messages, open] = [await relay(), await relay()];
    await paired();
    const p = await me([open], [messages]);
    await becomes(p, messages, "dm", "quiet");
    await becomes(p, open, "public", "caught-up");
    await waitFor(() => signer.of("switch_relays").length === 1);
    const before = signer.asked.length;
    await world.h.gateway.stop();
    const message = wrap();
    messages.store(message);
    await start();
    await waitFor(() => told(p).includes(message.id));
    await becomes(p, messages, "dm", "caught-up");
    await sleep(300);
    // One for each connection to a relay that wants a sign-in. The other shows its posts to everybody.
    expect(signer.of("sign_event")).toHaveLength(2);
    expect(methods(signer.asked.slice(before))).toEqual(["sign_event", "switch_relays"]);
    expect(new Set(signer.asked.map((a) => a.client)).size).toBe(1);
  });

  it("ten relays cost ten questions, a lost connection one more, and a day without one none", async () => {
    const relays = await Promise.all(Array.from({ length: 10 }, () => relay()));
    // Without a sign of life: one that is out while the clock jumps by an hour would count as missing.
    await paired({ limits: { max_read_relays: 10 }, timing: { probeIntervalSeconds: 3600 } });
    const p = await me([], relays);
    await waitFor(async () => (await diagnostics(p)).readiness.dm === "ok");
    expect(signer.of("sign_event")).toHaveLength(10);
    const listens = () =>
      relays.every((r) => r.openSubs().some((c) => c.authed === pk && c.subs.length > 0));
    relays[0]?.dropConnections();
    await waitFor(() => relays[0]?.auths === 2 && listens());
    for (let hour = 1; hour <= 24; hour++) {
      ahead = hour * 3600;
      for (const r of relays) {
        r.rechallenge();
      }
      await sleep(20);
    }
    expect(listens()).toBe(true);
    expect(signer.of("sign_event")).toHaveLength(11);
  });

  it("goes where the signer wants to be asked, and stays there", async () => {
    const [r, next] = [await relay(), await relay()];
    await signer.wake(next);
    signer.answers.switch_relays = {
      result: JSON.stringify([next.url, "wss://10.0.0.1", "nonsense", 7]),
    };
    await start({ allowInsecureEndpoints: true });
    await pairings().pair(signer.address(line));
    await waitFor(() => line.openConnections === 1 && next.openConnections === 2);
    expect(kept()?.relays[0]).toBe(next.url);
    await world.h.gateway.stop();
    signer.answers.switch_relays = { result: JSON.stringify(["https://nowhere.example.com"]) };
    const { connections } = line;
    await start();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    await sleep(100);
    // An answer without a relay that can be used changes nothing.
    expect([kept()?.relays[0], line.connections]).toEqual([next.url, connections]);
  });

  it("answers of another key are dropped, also with the right number in them", async () => {
    const r = await relay();
    signer.does = "hold";
    await paired();
    const p = await me([], [r]);
    const [question] = await waitFor(() => {
      const asked = signer.of("sign_event");
      return asked.length > 0 && asked;
    });
    const { client, id, params } = question as Asked;
    const event = finalizeEvent(JSON.parse(params[0] as string), sk);
    const answer = { id, result: JSON.stringify(event) };
    const toUs = (subId: string) => subId === "signer";
    line.force(sealedFor(client, answer, generateSecretKey()), toUs);
    // Under the signer's name, with a signature that does not hold.
    const forged = sealedFor(client, answer, generateSecretKey());
    line.force({ ...forged, pubkey: signer.pubkey }, toUs);
    await sleep(200);
    expect(r.auths).toBe(0);
    signer.release();
    await becomes(p, r, "dm", "quiet");
  });

  it.each<[string, NonNullable<MadeUpRemoteSigner["instead"]>]>([
    ["another key", (t) => finalizeEvent(t, TEST_SECRET_KEYS.bob)],
    ["another kind", (t) => finalizeEvent({ ...t, kind: 1, content: "hello from me" }, sk)],
    [
      "another challenge",
      (t) =>
        finalizeEvent({ ...t, tags: [t.tags[0] as string[], ["challenge", "of another"]] }, sk),
    ],
    ["no event at all", () => "yes"],
  ])("%s: nothing of it reaches the relay", async (_name, instead) => {
    const r = await relay();
    signer.instead = instead;
    await paired(quick);
    const p = await me([], [r]);
    await says(p, r, "dm", "your signer signed something else than it was asked for");
    expect([questions("invalid"), r.auths]).toEqual([1, 0]);
  });
});

describe("a phone that sleeps, or says no", () => {
  it("has one question for each relay when it wakes, whatever became of the day", async () => {
    const [r, other] = [await relay(), await relay()];
    await paired(quick);
    signer.sleep();
    const p = await me([r], [r, other]);
    await says(p, r, "dm", "your signer did not answer");
    const post = mention(p);
    r.publish(post);
    await waitFor(() => told(p).includes(post.id));
    for (const at of [310, 950, 2200]) {
      ahead = at;
      await waitFor(() => questions("silent") === 2 * ([310, 950, 2200].indexOf(at) + 2));
    }
    const until = line.events
      .filter((e) => e.tags.some(([, value]) => value === signer.pubkey))
      .map((e) => Number(e.tags.find(([name]) => name === "expiration")?.[1]) - e.created_at);
    // The one before has run out when the next one comes, five minutes later at the earliest.
    expect(new Set(until)).toEqual(new Set([300, 1]));
    expect(until.filter((seconds) => seconds === 300)).toHaveLength(9);
  });

  it("answers late: it is asked again at once, once, while its person is there", async () => {
    const r = await relay();
    signer.does = "hold";
    await paired(quick);
    const p = await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    signer.release();
    await waitFor(() => signer.of("sign_event").length === 2);
    await waitFor(() => questions("silent") === 2);
    signer.release();
    await sleep(600);
    expect([signer.of("sign_event").length, r.auths]).toEqual([2, 0]);
    signer.does = "sign";
    ahead = 700;
    await becomes(p, r, "dm", "quiet");
  });

  it("a no that comes late is a no", async () => {
    const r = await relay();
    signer.does = "hold";
    await paired(quick);
    const p = await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    const { client, id } = signer.of("sign_event")[0] as Asked;
    signer.say(client, { id, error: "not now" });
    await sleep(100);
    ahead = 86400;
    r.dropConnections();
    await says(p, r, "dm", "your signer refused to sign in at this relay");
    await sleep(500);
    expect(signer.of("sign_event")).toHaveLength(1);
  });

  it("a no holds over a restart, until they tap or pair anew", async () => {
    const r = await relay();
    const no = "your signer refused to sign in at this relay";
    signer.does = "refuse";
    await paired(quick);
    const p = await me([], [r]);
    await says(p, r, "dm", no);
    await world.h.gateway.stop();
    ahead = 86400;
    await start(quick);
    await says(p, r, "dm", no);
    await sleep(500);
    expect(signer.of("sign_event")).toHaveLength(1);
    await test(p);
    await waitFor(() => signer.of("sign_event").length === 2);
    await says(p, r, "dm", no);
    signer.does = "sign";
    signer.secret = "another";
    await pairings().pair(signer.address(line));
    await becomes(p, r, "dm", "quiet");
    expect(signer.of("sign_event")).toHaveLength(3);
    // The session before is over, for the signer too.
    await waitFor(() => signer.clients.size === 1);
  });

  it("a page it wants opened is shown, and opened by nobody", async () => {
    const r = await relay();
    signer.page = "https://signer.example.com/confirm?q=1";
    await paired(quick);
    const p = await me([], [r]);
    await says(p, r, "dm", "your signer did not answer");
    expect(pairings().state.page).toBe(signer.page);
    signer.page = undefined;
    signer.release();
    await becomes(p, r, "dm", "quiet");
    expect(pairings().state.page).toBeUndefined();
    signer.page = "javascript:alert(1)";
    r.dropConnections();
    await waitFor(() => questions("silent") === 2);
    expect(pairings().state.page).toBeUndefined();
  });

  it("behind relays that are gone it is asked nothing, and at once when one is back", async () => {
    const r = await relay();
    await paired({ timing: { signerTimeoutSeconds: 0.2 } });
    const { port } = line;
    await line.stop();
    await waitFor(() => !pairings().state.reachable);
    const p = await me([r], [r]);
    await says(p, r, "dm", "your signer cannot be reached: none of its relays answers");
    await becomes(p, r, "public", "caught-up");
    ahead = 3000;
    await sleep(500);
    expect([questions("silent"), signer.of("sign_event")]).toEqual([0, []]);
    await line.start(port);
    signer.sleep();
    await signer.wake(line);
    // They look why nothing rings.
    await test(p);
    await becomes(p, r, "dm", "quiet");
    expect(questions("signed")).toBe(1);
  });

  it("behind relays that are gone it stops no messages from a relay that wants no sign-in", async () => {
    const r = await relay();
    r.noChallenge = true;
    await paired(quick);
    const p = await me([], [r]);
    await becomes(p, r, "dm", "unverified");
    await line.stop();
    await waitFor(() => !pairings().state.reachable);
    r.dropConnections();
    const message = wrap();
    r.store(message);
    await waitFor(() => told(p).includes(message.id));
    await becomes(p, r, "dm", "caught-up");
    expect(signer.of("sign_event")).toEqual([]);
  });

  it("has two questions for one relay at most when it wakes, however often they have tapped", async () => {
    const r = await relay();
    await paired(quick);
    signer.sleep();
    const p = await me([], [r]);
    await says(p, r, "dm", "your signer did not answer");
    for (let tap = 1; tap <= 5; tap++) {
      world.h.gateway.setup?.askAgain();
      await sleep(600);
    }
    expect(questions("silent")).toBe(2);
    await signer.wake(line);
    // Whichever they answer, the one that can still be used follows at once.
    await becomes(p, r, "dm", "quiet");
    // The second was sent again with each tap, in case nobody had heard it, and is the same question still.
    expect(new Set(signer.of("sign_event").map((a) => a.id)).size).toBe(3);
    signer.sleep();
    r.dropConnections();
    await waitFor(() => questions("silent") === 3);
    // The ones before have run out by then.
    ahead = 310;
    await waitFor(() => questions("silent") === 4);
    world.h.gateway.setup?.askAgain();
    await waitFor(() => questions("silent") === 5);
  });

  it("is asked when they tap, though two questions got lost while its app was closed", async () => {
    const r = await relay();
    await paired(quick);
    signer.sleep();
    const p = await me([], [r]);
    await waitFor(() => questions("silent") === 1);
    // They look why nothing rings, which asks a second time.
    world.h.gateway.setup?.cameBy();
    await waitFor(() => questions("silent") === 2);
    // Most relays do not keep such events for anybody.
    line.events.length = 0;
    await signer.wake(line);
    world.h.gateway.setup?.askAgain();
    await becomes(p, r, "dm", "quiet");
    // The one that could still be answered, but not in time, and the one that followed.
    expect(signer.of("sign_event")).toHaveLength(2);
  });

  it("is asked when they tap, though it opened its app a moment after the question", async () => {
    const r = await relay();
    await paired();
    signer.sleep();
    const p = await me([], [r]);
    await waitFor(() => line.events.some((e) => e.tags.some(([, to]) => to === signer.pubkey)));
    await sleep(100);
    line.events.length = 0;
    await signer.wake(line);
    await test(p);
    await becomes(p, r, "dm", "quiet");
    expect(signer.of("sign_event")).toHaveLength(1);
  });

  it("a relay that keeps silent is noticed, and the connection made anew", async () => {
    await paired({ timing: { probeIntervalSeconds: 0.1 } });
    await sleep(500);
    expect(pairings().state.reachable).toBe(true);
    const { connections } = line;
    line.silent = true;
    await waitFor(() => line.connections > connections);
    expect(pairings().state.reachable).toBe(false);
    line.silent = false;
    await waitFor(() => pairings().state.reachable);
  });
});

describe("the end", () => {
  it("closes what was signed in at once, and leaves no key behind", async () => {
    const r = await relay();
    await paired();
    const p = await me([r], [r]);
    await becomes(p, r, "dm", "quiet");
    await becomes(p, r, "public", "caught-up");
    const key = kept()?.client_key as string;
    expect(files()).toContain(key);
    pairings().unpair();
    await waitFor(() => r.openSubs().every((c) => c.authed === undefined), 1000);
    await becomes(p, r, "dm", "auth-required");
    await says(
      p,
      r,
      "dm",
      "the relay asks for a sign-in, and you have given this server no signer",
    );
    expect(files()).not.toContain(key);
    await waitFor(() => signer.clients.size === 0);
    const post = mention(p);
    r.publish(post);
    await waitFor(() => told(p).includes(post.id));
    await world.h.gateway.stop();
    await start();
    expect(pairings().state.since).toBeUndefined();
  });

  it("does not wait for a signer that is away", async () => {
    const r = await relay();
    await paired();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "quiet");
    await line.stop();
    await waitFor(() => !pairings().state.reachable);
    // A sign-in holds without its signer.
    expect((await diagnostics(p)).readiness.dm).toBe("ok");
    pairings().unpair();
    await waitFor(() => r.openSubs().every((c) => c.authed === undefined), 1000);
    expect(kept()).toBeUndefined();
  });

  it("does not start with a key file beside it, or for another owner", async () => {
    await paired();
    await world.h.gateway.stop();
    const keySigner = { signer: { pubkey: pk, signIn: async () => null } };
    await expect(world.h.start(on({ owner: pk }), keySigner)).rejects.toThrow(
      "OWNER_KEY_FILE and a paired signer are both there",
    );
    await expect(world.h.start(on({ owner: getPublicKey(TEST_SECRET_KEYS.bob) }))).rejects.toThrow(
      "the signer of somebody else than OWNER",
    );
  });

  it("another gateway key cannot open what is kept: the signer is paired anew", async () => {
    await paired();
    expect(files()).toContain(kept()?.client_key);
    await world.h.gateway.stop();
    await start({ secretKey: generateSecretKey() });
    expect([kept(), pairings().state.since]).toEqual([undefined, undefined]);
    expect(world.h.logs.join()).toContain("has to be paired anew");
  });
});

it("a whole run leaves no key, secret, address of the signer or challenge in the log or an answer", async () => {
  const [messages, members, refuses] = [await relay(), await membersOnly(), await relay()];
  refuses.rejectAuth = true;
  await start(quick);
  const p = await me([members], [messages, refuses]);
  const { secret } = signer;
  await failure(pairings().pair(signer.address("ws://127.0.0.1:9/")));
  await pairings().pair(signer.address(line));
  await becomes(p, messages, "dm", "quiet");
  await becomes(p, members, "public", "caught-up");
  await becomes(p, refuses, "dm", "auth-required");
  const { client_key: sealed = "" } = kept() ?? {};
  await world.h.restart(on({ owner: pk, ...quick }));
  await becomes(p, messages, "dm", "quiet");
  const { address } = pairings().offer([line.url]);
  await test(p);
  line.dropConnections();
  await waitFor(() => pairings().state.reachable);
  const { gateway } = world.h;
  const said = [
    ...world.h.logs,
    gateway.metricsText(),
    JSON.stringify([await diagnostics(p), gateway.metadata(), gateway.health()]),
  ].join("\n");
  pairings().unpair();
  const written = `${said}\n${world.h.logs.join("\n")}`;
  expect(signer.challenges.length).toBeGreaterThan(4);
  for (const word of [
    secret,
    new URL(address).searchParams.get("secret"),
    new URL(address).hostname,
    signer.pubkey,
    line.url,
    `:${line.port}`,
    sealed,
    ...signer.clients,
    ...signer.challenges,
    ...signer.asked.map((a) => a.client),
    nip19.nsecEncode(sk),
  ]) {
    expect(written).not.toContain(word);
  }
});
