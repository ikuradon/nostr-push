/** The setup page of a personal gateway (GUIDE §1.15): who gets in, what they can do, and how it ends. */
import { existsSync, statSync } from "node:fs";
import { unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import { CODE_SECONDS, issueCode } from "../src/setup-access.ts";
import { Browser, ORIGIN } from "./support/browser.ts";
import { sleep, waitFor } from "./support/harness.ts";
import { mention, on } from "./support/outside.ts";
import { personalWorld, pk, sk } from "./support/person.ts";
import type { TestRelay } from "./support/relay.ts";
import { MadeUpRemoteSigner } from "./support/remote-signer.ts";

const { world, relay, told, me, becomes, says, wrap } = personalWorld();
const npub = nip19.npubEncode(pk);

let browser: Browser;
let ahead: number;
beforeEach(() => {
  browser = new Browser(() => world.h.gateway);
  ahead = 0;
});

/** Starts it as the program does, and returns the code it prints. */
const start = async (over: ConfigInput = {}, onWiped = () => {}): Promise<string | undefined> => {
  const now = () => unixNow() + ahead;
  const gateway = await world.h.start(on({ owner: pk, ...over }), { now, onWiped });
  return gateway.setup?.firstCode();
};
const enter = async (code: string | undefined) =>
  (await browser.press("enter", { code: code ?? "" })).status;
const kept = () => world.h.gateway.store.getPairing(pk);
const phone = async (person = sk): Promise<{ signer: MadeUpRemoteSigner; line: TestRelay }> => {
  const line = await relay();
  const signer = new MadeUpRemoteSigner(person);
  await signer.wake(line);
  return { signer, line };
};

describe("who gets in", () => {
  it("nobody without the code, with a wrong one, or with the one of an earlier start", async () => {
    const old = await start();
    await world.h.gateway.stop();
    const code = await start();
    expect(code).toMatch(/^([0-9a-z]{5}-){5}[0-9a-z]$/);
    for (const wrong of ["", old, "0".repeat(26), `${code}0`]) {
      expect(await enter(wrong)).toBe(403);
    }
    expect(await browser.reads()).not.toContain(npub);
    expect((await browser.press("unpair")).status).toBe(401);
    // As somebody types it who reads it off another screen.
    expect(await enter(` ${code?.replaceAll("-", " ").replaceAll("0", "O").toUpperCase()}`)).toBe(
      303,
    );
    expect(await browser.reads()).toContain(`This server is for <code>${npub}</code>`);
  });

  it("takes five tries a minute from one address, and lets others go on", async () => {
    const code = await start({ trustProxy: true });
    const from = (ip: string, typed: string | undefined) =>
      fetch(`http://127.0.0.1:${world.h.gateway.port}/setup/enter`, {
        method: "POST",
        headers: { Origin: ORIGIN, "X-Forwarded-For": ip },
        body: new URLSearchParams({ code: typed ?? "" }),
        redirect: "manual",
      }).then((r) => r.status);
    for (let i = 0; i < 5; i++) {
      expect(await from("203.0.113.1", "a guess")).toBe(403);
    }
    expect(await from("203.0.113.1", code)).toBe(429);
    expect(await from("198.51.100.1", code)).toBe(303);
  });

  it("counts them by the header in which a hosting platform names the client", async () => {
    // As Fly.io does it: the last address in X-Forwarded-For is its own.
    const code = await start({ trustProxy: "fly-client-ip" });
    const from = async (ip: string, typed: string | undefined) => {
      const { port } = world.h.gateway;
      const headers = {
        Origin: ORIGIN,
        "X-Forwarded-For": `${ip}, 192.0.2.1`,
        "Fly-Client-IP": ip,
      };
      const body = new URLSearchParams({ code: typed ?? "" });
      const init = { method: "POST", headers, body, redirect: "manual" } as const;
      return (await fetch(`http://127.0.0.1:${port}/setup/enter`, init)).status;
    };
    for (let i = 0; i < 6; i++) {
      expect(await from("203.0.113.1", "a guess")).toBe(i < 5 ? 403 : 429);
    }
    expect(await from("198.51.100.1", code)).toBe(303);
  });

  it("the first code ends with the pairing, also for later starts; whoever is in stays in", async () => {
    const { signer, line } = await phone();
    const code = await start();
    expect(await enter(code)).toBe(303);
    await browser.press("pair", { address: signer.address(line) });
    await waitFor(async () => (await browser.reads()).includes("Your signer is paired"));
    const other = new Browser(() => world.h.gateway);
    expect((await other.press("enter", { code: code ?? "" })).status).toBe(403);
    await world.h.gateway.stop();
    expect(await start()).toBeUndefined();
    expect(await browser.reads()).toContain("Paired since");
    ahead = 3700;
    expect(await browser.reads()).not.toContain(npub);
  });

  it("a code from the command line is good for one time and one hour", async () => {
    await start();
    const { store } = world.h.gateway;
    const code = issueCode(store, unixNow() + CODE_SECONDS);
    expect(await enter(code)).toBe(303);
    expect(await enter(code)).toBe(403);
    const late = issueCode(store, unixNow() + CODE_SECONDS);
    ahead = CODE_SECONDS + 1;
    expect(await enter(late)).toBe(403);
  });

  it("the owner's signature opens it, once; no other key's and none for another address", async () => {
    await start();
    expect((await browser.sign(TEST_SECRET_KEYS.bob)).status).toBe(403);
    expect((await browser.sign(sk, `${ORIGIN}/v1/subscriptions`)).status).toBe(401);
    expect(browser.cookie).toBe("");
    expect((await browser.sign(sk)).status).toBe(200);
    expect(await browser.reads()).toContain(npub);
    await browser.press("leave");
    expect(browser.cookie).toBe("");
    expect(await browser.reads()).not.toContain(npub);
  });

  it("no other site can press a button, read the page, frame it or have it load anything", async () => {
    const { signer, line } = await phone();
    const code = await start();
    const entered = await browser.press("enter", { code: code ?? "" });
    const cookie = entered.headers.get("set-cookie");
    expect(cookie).toMatch(
      /^__Host-setup=\S+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3600; Secure$/,
    );
    await browser.press("pair", { address: signer.address(line) });
    await waitFor(() => kept());
    for (const origin of ["https://evil.example.com", "null"]) {
      expect((await browser.press("unpair", {}, origin)).status).toBe(403);
    }
    expect(kept()).toBeDefined();
    const { headers, text } = await browser.open();
    expect(headers.get("access-control-allow-origin")).toBeNull();
    expect(headers.get("cache-control")).toBe("no-store");
    const policy = headers.get("content-security-policy") ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain("unsafe");
    expect(text).not.toMatch(/(src|href)="(?!nostrconnect:)[a-z]*:?\/\//);
  });

  it("there is no such page on a gateway for others", async () => {
    await world.h.start(on());
    expect((await browser.open()).status).toBe(404);
    expect((await browser.press("enter", { code: "x" })).status).toBe(404);
    expect(world.h.gateway.setup).toBeUndefined();
  });
});

describe("pairing on the page", () => {
  it("by the signer's address: messages ring, and the relays say how they are", async () => {
    const { signer, line } = await phone();
    const [posts, messages] = [await relay(), await relay()];
    await enter(await start());
    expect(await browser.reads()).toContain("No phone or browser is registered yet");
    const p = await me([posts], [messages]);
    await becomes(p, messages, "dm", "auth-required");
    await becomes(p, posts, "public", "caught-up");
    const before = await browser.reads();
    expect(before).toContain(`<code>${posts.url}</code><br>Posts: watched.`);
    expect(before).toContain(`<code>${messages.url}</code><br>Messages: needs you.`);
    signer.answers.connect = "nothing";
    await browser.press("pair", { address: ` ${signer.address(line)}\n` });
    expect(await browser.reads()).toContain("Waiting for your signer");
    await browser.press("stop");
    expect(await browser.reads()).toContain("Your signer shows an address");
    delete signer.answers.connect;
    await browser.press("pair", { address: signer.address(line) });
    await becomes(p, messages, "dm", "quiet");
    const message = wrap();
    messages.publish(message);
    await waitFor(() => told(p).includes(message.id));
    expect(await browser.reads()).toContain(`<code>${messages.url}</code><br>Messages: watched.`);
  });

  it("by an address of the gateway, at the relay that somebody names", async () => {
    const { signer, line } = await phone();
    await enter(await start({ signerRelays: ["wss://relay.example.com"] }));
    expect(await browser.reads()).toContain('value="wss://relay.example.com"');
    await browser.press("offer", { relays: line.url });
    const { text } = await browser.open();
    expect(text).toContain('<svg class="qr"');
    const address = /href="(nostrconnect:[^"]+)"/.exec(text)?.[1]?.replaceAll("&#38;", "&") ?? "";
    await waitFor(() => line.openSubs().some((c) => c.subs.some((s) => s.subId === "signer")));
    signer.scan(address);
    await waitFor(async () => (await browser.reads()).includes("Your signer is paired"));
    expect(kept()?.signer).toBe(signer.pubkey);
    expect((await browser.open()).text).not.toContain("nostrconnect:");
  });

  it("says why it did not work, and shows what the signer wants opened as text", async () => {
    const { signer, line } = await phone(TEST_SECRET_KEYS.bob);
    await enter(await start());
    await browser.press("pair", { address: "bunker://nonsense" });
    expect(await browser.reads()).toContain("Not paired: this is no address of a signer");
    await browser.press("offer", { relays: "https://relay.example.com" });
    expect(await browser.reads()).toContain("Not paired: none of these relays can be used");
    await browser.press("pair", { address: signer.address(line) });
    await waitFor(async () =>
      (await browser.reads()).includes("Not paired: this signer signs as somebody"),
    );
    expect(kept()).toBeUndefined();

    const mine = await phone();
    const r = await relay();
    mine.signer.page = 'https://signer.example.com/?"><script>alert(1)</script>';
    await browser.press("pair", { address: mine.signer.address(mine.line) });
    await waitFor(() => kept());
    await me([], [r]);
    await waitFor(async () => (await browser.reads()).includes("https://signer.example.com/"));
    expect((await browser.open()).text).not.toContain("<script>alert");
  });

  it("whoever opens it is asked by a silent signer again, but only a tap undoes a no", async () => {
    const { signer, line } = await phone();
    const [silent, refused] = [await relay(), await relay()];
    const quick = { timing: { signerTimeoutSeconds: 0.2 } };
    await enter(await start(quick));
    await browser.press("pair", { address: signer.address(line) });
    await waitFor(() => kept());
    signer.does = "refuse";
    const no = await me([], [refused]);
    await says(no, refused, "dm", "your signer refused to sign in at this relay");
    signer.does = "hold";
    const p = await me([], [silent]);
    await says(p, silent, "dm", "your signer did not answer");
    signer.does = "sign";
    const asked = signer.of("sign_event").length;
    ahead = 61;
    await browser.open();
    await becomes(p, silent, "dm", "quiet");
    await sleep(200);
    expect(signer.of("sign_event")).toHaveLength(asked + 1);
    await browser.press("ask");
    await becomes(no, refused, "dm", "quiet");
  });
});

describe("the end", () => {
  const signedIn = async (onWiped = () => {}) => {
    const { signer, line } = await phone();
    const r = await relay();
    await enter(await start({}, onWiped));
    await browser.press("pair", { address: signer.address(line) });
    await waitFor(() => kept());
    const p = await me([r], [r]);
    await becomes(p, r, "dm", "quiet");
    await becomes(p, r, "public", "caught-up");
    return { signer, line, r, p };
  };
  const nobodySignedIn = (r: TestRelay) =>
    waitFor(() => r.openSubs().every((c) => c.authed === undefined), 1000);

  it("of the pairing: at once, also with the signer away, and posts go on", async () => {
    const { line, r, p } = await signedIn();
    await line.stop();
    await waitFor(() => !world.h.gateway.pairings.state.reachable);
    expect(await browser.reads()).toContain("None of your signer's relays answers");
    await browser.press("unpair");
    await nobodySignedIn(r);
    expect(kept()).toBeUndefined();
    expect(await browser.reads()).toContain("The pairing has ended");
    const post = mention(p);
    r.publish(post);
    await waitFor(() => told(p).includes(post.id));
  });

  it("of the pairing by another process, which could not reach this one", async () => {
    const { signer, r } = await signedIn();
    world.h.gateway.store.deletePairing(pk);
    world.h.gateway.maintenance();
    await nobodySignedIn(r);
    await waitFor(() => signer.clients.size === 0);
  });

  it("of everything: only when they say so twice, and then nothing is left", async () => {
    let wiped = false;
    const { signer, r } = await signedIn(() => {
      wiped = true;
    });
    expect(statSync(world.h.dbPath).mode & 0o077).toBe(0);
    await browser.press("delete");
    expect(kept()).toBeDefined();
    // Somebody clicks two times.
    const [{ text }] = await Promise.all([
      browser.press("delete", { sure: "yes" }),
      browser.press("delete", { sure: "yes" }).catch(() => {}),
    ]);
    expect(text).toContain("Everything is deleted");
    await waitFor(() => wiped);
    expect(["", "-wal", "-shm"].filter((end) => existsSync(`${world.h.dbPath}${end}`))).toEqual([]);
    await waitFor(() => r.openConnections === 0 && signer.clients.size === 0, 1000);
    // The same settings make a new gateway, which knows nobody.
    expect(await start()).toBeDefined();
    expect(world.h.gateway.store.listSubscriptions()).toEqual([]);
  });
});

it("the counters, which say when a message came, are shown to nobody without the token", async () => {
  const token = "a token for this test";
  const ask = async (given: string) => {
    const headers = { Authorization: `Bearer ${given}` };
    const res = await fetch(`http://127.0.0.1:${world.h.gateway.port}/metrics`, { headers });
    return [res.status, (await res.text()).includes("nostr_push_")];
  };
  await start();
  expect(await ask(token)).toEqual([401, false]);
  await world.h.gateway.stop();
  await start({ metricsToken: token });
  expect(await ask("another one")).toEqual([401, false]);
  expect(await ask(token)).toEqual([200, true]);
});

it("no public answer names the owner, and everybody else is told it is closed, whatever they ask", async () => {
  const { h } = world;
  const r = await relay();
  await start();
  const p = await me([r], [r]);
  await becomes(p, r, "public", "caught-up");
  const { bob } = TEST_SECRET_KEYS;
  const said: string[] = [];
  const base = `http://127.0.0.1:${h.gateway.port}`;
  for (const path of [
    "/.well-known/nostr-push.json",
    "/",
    "/setup",
    "/healthz",
    "/metrics",
    "/nothing",
    "/v1/subscriptions",
    `/v1/subscriptions/${p.id}`,
    `/v1/subscriptions/${p.id}/relays`,
    "/v1/9a/unknown",
  ]) {
    for (const method of ["GET", "OPTIONS", "POST", "DELETE"]) {
      const res = await fetch(`${base}${path}`, { method });
      said.push(`${path} ${JSON.stringify([...res.headers])} ${await res.text()}`);
    }
  }
  const body = { generation: 2, endpoint: "https://push.example.org/x" };
  for (const [method, path] of [
    ["POST", "/subscriptions"],
    ["GET", "/subscriptions"],
    ["GET", `/subscriptions/${p.id}`],
    ["GET", "/subscriptions/unknown"],
    ["GET", `/subscriptions/${p.id}/relays`],
    ["PATCH", `/subscriptions/${p.id}`],
    ["PUT", `/subscriptions/${p.id}/endpoint`],
    ["DELETE", `/subscriptions/${p.id}`],
  ] as const) {
    const answer = await h.nip98(bob, method, path, method === "GET" ? undefined : body);
    expect([path, method, answer.status, answer.body?.error]).toEqual([
      path,
      method,
      403,
      "closed",
    ]);
    said.push(JSON.stringify(answer.body));
  }
  expect(said).toHaveLength(48);
  for (const text of [...said, ...h.logs]) {
    expect(text).not.toMatch(new RegExp(`${pk}|${npub}`));
  }
  expect((await h.nip98(sk, "GET", "/subscriptions")).status).toBe(200);
});
