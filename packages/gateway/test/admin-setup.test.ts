/** The setup of a personal gateway from the command line (GUIDE §1.15), with the gateway and without it. */
import { unixNow } from "@nostr-push/protocol";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it } from "vitest";
import { runSetup } from "../src/admin-setup.ts";
import { Browser } from "./support/browser.ts";
import { waitFor } from "./support/harness.ts";
import { on } from "./support/outside.ts";
import { personalWorld, pk, sk } from "./support/person.ts";
import type { TestRelay } from "./support/relay.ts";
import { MadeUpRemoteSigner } from "./support/remote-signer.ts";

const { world, relay, me, becomes } = personalWorld();
const npub = nip19.npubEncode(pk);

let line: TestRelay;
let signer: MadeUpRemoteSigner;
beforeEach(async () => {
  line = await relay();
  signer = new MadeUpRemoteSigner(sk);
  await signer.wake(line);
  await world.h.start(on({ owner: pk }));
});

/** A command as somebody types it, and what it says until it ends. */
const begin = (argv: string[], over: Record<string, string> = {}) => {
  const said: string[] = [];
  const env = {
    MODE: "personal",
    OWNER: npub,
    GATEWAY_ORIGIN: "https://push.example.com",
    DB_PATH: world.h.dbPath,
    PORT: String(world.h.gateway.port),
    ...over,
  };
  const say = (text: string) => said.push(text);
  const code = runSetup(argv, { out: say, err: say, env, terminal: true }, "usage");
  return { said, code };
};
const run = async (argv: string[], over: Record<string, string> = {}) => {
  const { said, code } = begin(argv, over);
  return { code: await code, said: said.join("\n") };
};
const kept = () => world.h.gateway.store.getPairing(pk);

describe("with the gateway", () => {
  it("pairs by the signer's address, says how it is, and ends it at once", async () => {
    const r = await relay();
    const p = await me([], [r]);
    await becomes(p, r, "dm", "auth-required");
    expect((await run(["status"])).said).toMatch(/Signer: +none.*needs you/s);
    expect(await run(["pair", signer.address(line)])).toMatchObject({
      code: 0,
      said: expect.stringContaining("Your signer is paired."),
    });
    await becomes(p, r, "dm", "quiet");
    const { said } = await run(["status"]);
    expect(said).toContain(`For:      ${npub}`);
    expect(said).toMatch(/Signer: +paired since .* UTC\nDevices: +1\n/);
    expect(said).toContain(`${r.url}  messages: watched`);
    expect(await run(["unpair"])).toMatchObject({ code: 0 });
    await waitFor(() => r.openSubs().every((c) => c.authed === undefined), 1000);
    expect(kept()).toBeUndefined();
    expect(await run(["unpair"])).toEqual({ code: 1, said: "no signer is paired" });
    // Nobody finds a way in that a command has left behind.
    const rows = world.h.gateway.store.db.prepare("SELECT * FROM setup_access").all();
    expect(rows).toEqual([]);
  });

  it("pairs by an address of the gateway, which can be scanned off the terminal", async () => {
    const { said, code } = begin(["pair", "--relay", line.url]);
    const address = await waitFor(() => said.find((s) => s.startsWith("nostrconnect://")));
    expect(said.filter((s) => s.startsWith("\u001b[30;107m")).length).toBeGreaterThan(20);
    await waitFor(() => line.openSubs().some((c) => c.subs.some((s) => s.subId === "signer")));
    signer.scan(address);
    expect(await code).toBe(0);
    expect(kept()?.signer).toBe(signer.pubkey);
  });

  it("says why a pairing failed", async () => {
    const { code, said } = await run(["pair", "npub1me"]);
    expect([code, said]).toEqual([1, expect.stringContaining("this is no address of a signer")]);
    signer.secret = "used up";
    const used = signer.address(line).replace("used%20up", "another").replace("used up", "another");
    expect((await run(["pair", used])).said).toContain("your signer said no");
  });

  it("a new code opens the page, and the one before does not", async () => {
    const browser = new Browser(() => world.h.gateway);
    const codeOf = async () => (await run(["setup-code"])).said.split("\n")[1] as string;
    const before = await codeOf();
    const code = await codeOf();
    expect((await browser.press("enter", { code: before })).status).toBe(403);
    expect((await browser.press("enter", { code })).status).toBe(303);
    expect(await browser.reads()).toContain(npub);
  });

  it("knows the address that a hosting platform has put into a variable", async () => {
    const env = { GATEWAY_ORIGIN: "$HOSTED_AT", HOSTED_AT: "https://push.example.com" };
    expect((await run(["status"], env)).said).toContain("Address:  https://push.example.com\n");
  });

  it("is of no use for another mode, or without the settings", async () => {
    expect((await run(["status"], { MODE: "" })).code).toBe(2);
    expect((await run(["status"], { DB_PATH: `${world.h.dbPath}.not` })).said).toContain(
      "start the",
    );
    expect((await run(["pair"])).said).toBe("usage");
  });
});

it("without the gateway the pairing is deleted all the same, and the signer's owner told what to do", async () => {
  await world.h.gateway.pairings.pair(signer.address(line));
  const { port } = world.h.gateway;
  await world.h.gateway.stop();
  const gone = { PORT: String(port) };
  expect((await run(["status"], gone)).said).toContain(
    `does not answer at http://127.0.0.1:${port}`,
  );
  expect((await run(["unpair"], gone)).said).toContain("take the right away there too");
  await world.h.start(on({ owner: pk }), { now: unixNow });
  expect([kept(), world.h.gateway.pairings.state.since]).toEqual([undefined, undefined]);
});
