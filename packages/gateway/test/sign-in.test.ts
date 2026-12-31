/** Answering a challenge (NIP-42) with a signer that takes its time or cannot be trusted. */
import { finalizeEvent, getPublicKey, unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ConnectionHandlers, RelayConnection } from "../src/relay/connection.ts";
import { askSigner, OwnSignIn, PersonSignIn } from "../src/relay/sign-in.ts";
import { KeySigner, SignerRefused, signInTemplate } from "../src/signer.ts";
import { sleep, waitFor } from "./support/harness.ts";
import { TestRelay } from "./support/relay.ts";
import { MadeUpSigner } from "./support/signer.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const URL = "wss://relay.example.com/";

describe("what comes back from a signer", () => {
  const signer = () => new MadeUpSigner(alice);
  const ask = (s: MadeUpSigner) => askSigner(s, URL, "c1", 200);

  it("is sent as it was asked for, and nothing a signer put beside it", async () => {
    const s = signer();
    s.instead = (t) => ({ ...finalizeEvent(t, alice), note: "from the signer" });
    const event = await ask(s);
    expect(event).toMatchObject({ kind: 22242, pubkey: s.pubkey, content: "" });
    expect(event.tags).toEqual([
      ["relay", URL],
      ["challenge", "c1"],
    ]);
    expect(event).not.toHaveProperty("note");
  });

  const tags = [
    ["relay", URL],
    ["challenge", "c1"],
  ];
  it.each<[string, NonNullable<MadeUpSigner["instead"]>]>([
    ["another key", (t) => finalizeEvent(t, bob)],
    [
      "another key under the user's name",
      (t) => ({ ...finalizeEvent(t, bob), pubkey: getPublicKey(alice) }),
    ],
    ["another kind", (t) => finalizeEvent({ ...t, kind: 1 }, alice)],
    [
      "another challenge",
      (t) =>
        finalizeEvent(
          {
            ...t,
            tags: [
              ["relay", URL],
              ["challenge", "c2"],
            ],
          },
          alice,
        ),
    ],
    [
      "another relay",
      (t) =>
        finalizeEvent(
          {
            ...t,
            tags: [
              ["relay", "wss://other.example.com/"],
              ["challenge", "c1"],
            ],
          },
          alice,
        ),
    ],
    ["one tag more", (t) => finalizeEvent({ ...t, tags: [...tags, ["p", "x"]] }, alice)],
    ["a text", (t) => finalizeEvent({ ...t, content: "hello" }, alice)],
    ["an old time", (t) => finalizeEvent({ ...t, created_at: unixNow() - 120 }, alice)],
    [
      "a signature of something else",
      (t) => ({ ...finalizeEvent(t, alice), sig: "00".repeat(64) }),
    ],
    ["nothing", () => null],
  ])("%s is a fault of the signer and never sent", async (_name, instead) => {
    const s = signer();
    s.instead = instead;
    await expect(ask(s)).rejects.toMatchObject({ reason: "invalid" });
  });

  it("no answer and a no are told apart", async () => {
    const s = signer();
    s.does = "hold";
    await expect(ask(s)).rejects.toMatchObject({ reason: "silent" });
    s.does = "refuse";
    await expect(ask(s)).rejects.toMatchObject({ reason: "refused" });
  });
});

describe("the answer belongs to the socket and the challenge it was asked for", () => {
  let relay: TestRelay;
  let conn: RelayConnection;
  let signer: MadeUpSigner;
  const failed: string[] = [];

  const connect = (signIn = new OwnSignIn(signer, 20_000)): void => {
    const nothing = () => {};
    const handlers: ConnectionHandlers = {
      onOpen: nothing,
      onReady: nothing,
      onAuthFailed: (message) => failed.push(message),
      onEvent: nothing,
      onEose: nothing,
      onClosed: nothing,
      onDisconnect: nothing,
    };
    conn = new RelayConnection(
      { url: relay.url, label: "priv", allowPrivate: true, signIn },
      handlers,
    );
    conn.start();
  };

  beforeEach(async () => {
    failed.length = 0;
    relay = new TestRelay();
    await relay.start();
    signer = new MadeUpSigner(alice);
  });
  afterEach(async () => {
    conn.stop(true);
    await relay.stop();
  });

  it("a signature that comes after the socket went is not sent on the next one", async () => {
    signer.does = "hold";
    connect();
    await waitFor(() => signer.asked.length === 1);
    expect([conn.state, conn.authPending]).toEqual(["open", true]);
    relay.dropConnections();
    await waitFor(() => signer.asked.length === 2);
    signer.release();
    await waitFor(() => conn.state === "authenticated");
    expect(relay.authEvents.map((e) => e.tags[1]?.[1])).toEqual([signer.asked[1]?.challenge]);
  });

  it("only the newest challenge is answered", async () => {
    signer.does = "hold";
    connect();
    await waitFor(() => signer.asked.length === 1);
    relay.rechallenge();
    await waitFor(() => signer.asked.length === 2);
    signer.release();
    await waitFor(() => conn.state === "authenticated");
    expect(relay.auths).toBe(1);
  });

  it("the tag names the relay we connected to, whatever the challenge says", async () => {
    const other = '["relay","wss://other.example.com/"]';
    connect(new OwnSignIn(new KeySigner(alice), 20_000));
    await waitFor(() => conn.state === "authenticated");
    relay.rechallenge(other);
    await waitFor(() => relay.auths === 2 && !conn.authPending);
    expect(relay.authEvents[1]?.tags).toEqual([
      ["relay", relay.url],
      ["challenge", other],
    ]);
  });

  it("where nobody signs in time, the sign-in has failed and the connection stays", async () => {
    signer.does = "hold";
    connect(new OwnSignIn(signer, 50));
    await waitFor(() => failed.length === 1);
    expect([conn.state, conn.authPending, relay.auths]).toEqual(["auth-failed", false, 0]);
    signer.release();
    await sleep(50);
    expect([conn.ready, relay.auths]).toEqual([true, 0]);
  });
});

describe("two questions about one relay on a phone", () => {
  /** What the person says to each question, in the order they were asked. */
  let says: { yes: () => void; no: () => void }[];
  let refused: boolean;
  let signIn: PersonSignIn;
  let now: number;
  let asked: number;

  beforeEach(() => {
    says = [];
    refused = false;
    now = 1_000_000;
    asked = 0;
    const signIns = (relay: string, challenge: string) =>
      new Promise((resolve, reject) => {
        says.push({
          yes: () => resolve(finalizeEvent(signInTemplate(relay, challenge), alice)),
          no: () => reject(new SignerRefused("no")),
        });
      });
    signIn = new PersonSignIn(
      { pubkey: getPublicKey(alice), signIn: signIns },
      {
        now: () => now,
        timeoutMs: 30,
        onQuestion: () => {},
        refused: false,
        onRefused: (value) => {
          refused = value;
        },
        remind: () => {},
      },
    );
  });
  const ask = (): Promise<string> => {
    asked++;
    return signIn.answer(URL, `c${asked}`, new AbortController().signal).then(
      () => "signed",
      (e: { reason: string }) => e.reason,
    );
  };

  it("a no to the first holds, though the second has no answer, until they tap", async () => {
    expect(await ask()).toBe("silent");
    signIn.userIsThere(true);
    const second = ask();
    says[0]?.no();
    await sleep(1);
    expect(refused).toBe(true);
    expect(await second).toBe("silent");
    now += 86400;
    expect([refused, signIn.may(false), signIn.may(true)]).toEqual([true, false, false]);
    signIn.userIsThere(true);
    expect([refused, signIn.may(false)]).toEqual([false, true]);
    // The tap has taken it back, so silence is silence again.
    expect(await ask()).toBe("silent");
    now += 86400;
    expect(signIn.may(false)).toBe(true);
  });

  it("a no to the first, once they have said yes to the second, only clears it away", async () => {
    expect(await ask()).toBe("silent");
    signIn.userIsThere(true);
    const second = ask();
    says[1]?.yes();
    expect(await second).toBe("signed");
    signIn.settled(true);
    says[0]?.no();
    await sleep(1);
    expect([refused, signIn.may(false)]).toEqual([false, true]);
  });
});
