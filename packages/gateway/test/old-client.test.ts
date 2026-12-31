/**
 * Browser apps in use notice nothing of `zap`, `quote` and `post`: the SDK as it was before them does
 * what an app does, once against the gateway of that time (`answers.txt`, recorded) and here against
 * this one, with everything new switched on. Every byte it sends, gets and is woken with is the same.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { base64urlDecode, finalizeEvent, type NostrEvent, unixNow } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";
import type { Device } from "./support/push-service.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const [A, B] = [TEST_PUBKEYS.alice, TEST_PUBKEYS.bob];
const NOTE = "ab".repeat(32);
const file = (name: string) =>
  new URL(`../../../fixtures/sdk-before-opt-in/${name}`, import.meta.url);

interface Done {
  ok: boolean;
}
interface OldClient {
  create(input: object): Promise<{ settings: { id: string } }>;
  renew(id: string): Promise<number>;
  diagnostics(id: string): Promise<{ readiness: { public: string; dm: string } }>;
  list(): Promise<unknown[]>;
  remove(id: string): Promise<string>;
}
/** What the test uses of the old SDK. */
interface OldSdk {
  createNostrPush(opts: object): {
    state: { applied: { id: string } | null; gateway: unknown };
    start(): Promise<void>;
    setAccount(pubkey: string): Promise<void>;
    createDmConsent(): unknown;
    enable(input?: object): Promise<Done>;
    disable(): Promise<Done>;
    setCategories(categories: string[]): Promise<Done>;
    setFrom(from: string | object): Promise<Done>;
    updateLists(lists: NostrEvent[]): Promise<Done>;
    refresh(): Promise<Done>;
    sendTest(): Promise<Done>;
    withClient(fn: (client: OldClient) => Promise<unknown>): Promise<Done>;
  };
  NostrPushClient: new (opts: object) => OldClient;
  MemoryRecordStore: new () => object;
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

const signer = (sk: Uint8Array, pubkey: string) => ({
  getPublicKey: async () => pubkey,
  signEvent: async (t: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(t, sk),
});

it("the SDK as it was sends, gets and is woken as before", async () => {
  const sdk = (await import(file("sdk.js").href)) as OldSdk;
  const all: ConfigInput = { zaps: true, posts: true };
  await h.start(all);
  const names = new Map<string, string>();
  const lines: string[] = [];

  /** The app's `fetch`: writes down both ways, but not what a connection adds. */
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const res = await fetch(
      url.replace("https://push.example.com", `http://127.0.0.1:${h.gateway.port}`),
      init,
    );
    const text = await res.text();
    const auth = headers.get("Authorization")?.split(" ")[0] ?? "no";
    const sent = [...res.headers].filter(
      ([k]) => !["date", "connection", "keep-alive", "content-length", "etag"].includes(k),
    );
    lines.push(
      `> ${init?.method ?? "GET"} ${url} ${auth} ${headers.get("Content-Type") ?? "-"}`,
      String(init?.body ?? ""),
      `< ${res.status} ${sent.map((x) => x.join(": ")).join(", ")}`,
      text,
    );
    return new Response(res.status === 204 ? null : text, {
      status: res.status,
      headers: res.headers,
    });
  };
  const well = async (what: Promise<Done>) => expect(await what).toMatchObject({ ok: true });
  /** A browser with one push subscription. */
  const browser = async (name: string) => {
    const { endpoint, keys } = await h.push.device(name);
    names
      .set(endpoint, `<endpoint of ${name}>`)
      .set(keys.p256dh, "<p256dh>")
      .set(keys.auth, "<auth>");
    const bytes = (text: string) => base64urlDecode(text).buffer;
    const sub = {
      endpoint,
      options: { applicationServerKey: bytes(h.vapid.publicKey) },
      getKey: (name: "p256dh" | "auth") => bytes(keys[name]),
      unsubscribe: async () => true,
    };
    let on = false;
    return {
      getSubscription: async () => (on ? sub : null),
      subscribe: async () => {
        on = true;
        return sub;
      },
    };
  };

  const pushManager = await browser("phone");
  const push = sdk.createNostrPush({
    gateway: "https://push.example.com",
    signer: signer(alice, A),
    store: new sdk.MemoryRecordStore(),
    platform: {
      support: () => "supported",
      serviceWorker: {
        ready: Promise.resolve({ pushManager }),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      notification: { permission: "granted", requestPermission: async () => "granted" },
      permissions: undefined,
      fetch: fetchFn,
    },
  });
  const id = () => push.state.applied?.id as string;

  // An app that names nothing gets what it always got.
  lines.push("== a create that names no category");
  const plain = new sdk.NostrPushClient({
    gateway: "https://push.example.com",
    store: new sdk.MemoryRecordStore(),
    signer: signer(bob, B),
    fetch: fetchFn,
  });
  await browser("tablet");
  const { endpoint, keys } = h.push.devices.get("tablet") as Device;
  const { settings } = await plain.create({ subscription: { endpoint, keys } });
  names.set(settings.id, "<sub of tablet>");
  await plain.renew(settings.id);
  await plain.remove(settings.id);

  lines.push("== the managed API: on");
  await push.start();
  await push.setAccount(A);
  lines.push(`state.gateway ${JSON.stringify(push.state.gateway)}`);
  await well(
    push.enable({
      categories: ["reply", "mention", "repost", "reaction"],
      dm: push.createDmConsent(),
    }),
  );
  names.set(id(), "<sub>");

  lines.push("== its lists");
  await well(push.updateLists([note(alice, [["p", B]], "", 1_764_719_000, 10000)]));

  lines.push("== changes");
  await well(push.setCategories(["reply", "mention", "repost"]));
  await well(push.setFrom({ repost: "follows" }));
  await well(push.setFrom("all"));
  await well(push.setCategories(["reply", "mention", "repost", "reaction"]));

  // The gateway is updated: its database has no place yet for what is new.
  await h.gateway.stop();
  const db = new DatabaseSync(h.dbPath);
  db.exec("DROP TABLE IF EXISTS authors; PRAGMA user_version = 8");
  db.close();
  await h.start(all);
  await h.ready();

  lines.push("== renewed and read after an update");
  await well(push.withClient((c) => c.renew(id())));
  await well(push.refresh());
  await well(push.withClient((c) => c.list()));
  await well(
    push.withClient(async (c) => {
      await waitFor(async () => {
        const from = lines.length;
        const { readiness } = await c.diagnostics(id());
        const ready = readiness.public === "ok" && readiness.dm === "ok";
        if (!ready) {
          lines.splice(from);
        }
        return ready;
      });
    }),
  );

  const zap = [
    ["p", A],
    ["e", NOTE],
    ["bolt11", "lnbc210n1"],
    ["description", "{}"],
  ];
  const events: Record<string, NostrEvent> = {
    reply: note(
      carol,
      [
        ["e", NOTE, "", "root"],
        ["p", A],
      ],
      "an answer\nin two lines",
    ),
    comment: note(
      carol,
      [
        ["E", NOTE],
        ["K", "1"],
        ["e", NOTE],
        ["k", "1"],
        ["p", A],
      ],
      "a comment",
      unixNow(),
      1111,
    ),
    mention: note(carol, [["p", A]], "hello nostr:npub1example"),
    article: note(
      carol,
      [
        ["p", A],
        ["d", "x"],
        ["title", "On relays"],
      ],
      "long",
      unixNow(),
      30023,
    ),
    // This is what could have become something else.
    quote: note(
      carol,
      [
        ["p", A],
        ["q", NOTE, "", A],
      ],
      `look nostr:note1example`,
    ),
    long: note(carol, [["p", A]], "word ".repeat(400)),
    repost: note(
      carol,
      [
        ["p", A],
        ["e", NOTE],
      ],
      "",
      unixNow(),
      6,
    ),
    "generic repost": note(
      carol,
      [
        ["p", A],
        ["e", NOTE],
        ["k", "30023"],
      ],
      "",
      unixNow(),
      16,
    ),
    reaction: note(
      carol,
      [
        ["p", A],
        ["e", NOTE],
      ],
      "+",
      unixNow(),
      7,
    ),
    message: note(carol, [["p", A]], "sealed", unixNow() - 7200, 1059),
    // None of these is for somebody who did not ask.
    zap: note(carol, zap, "", unixNow(), 9735),
    post: note(carol, [], "good morning"),
    "one's own": note(alice, [["p", A]], "to myself"),
    muted: note(bob, [["p", A]], "again"),
  };
  for (const [name, e] of Object.entries(events)) {
    names.set(e.id, `<${name}>`);
    h.relay.publish(e);
  }
  await waitFor(() => h.push.for("phone").length >= 10, 8000, "ten pushes");
  await well(push.sendTest());
  // Whatever came after them would have come before this one.
  const last = note(carol, [["p", A]], "the last one");
  names.set(last.id, "<the last one>");
  h.relay.publish(last);
  await waitFor(() => h.push.for("phone").some((p) => p.id === last.id), 8000, "the last one");
  await waitFor(() => h.gateway.store.queueDepth() === 0);

  lines.push("== off");
  await well(push.disable());

  lines.push("== what the phone was woken with");
  const pushes = h.push.deliveries.map(({ payload, headers, bodyLength }) => {
    const { urgency, topic, "content-encoding": encoding, "content-type": type } = headers;
    // It is what is left of a day or an hour, so a second may have passed.
    const ttl = Math.ceil(Number(headers.ttl) / 60) * 60;
    return `ttl ${ttl}, urgency ${urgency}, topic ${topic}, ${encoding}, ${type}, ${bodyLength} bytes ${JSON.stringify(payload)}`;
  });

  names
    .set(h.vapid.publicKey, "<vapid key>")
    .set(h.push.origin, "<push service>")
    .set(h.relay.url, "<relay>")
    .set(h.relay.url.replace("ws:", "http:"), "<relay, asked for its document>");
  let text = [...lines, ...pushes.map((p) => `push ${p}`)].join("\n");
  for (const [value, name] of names) {
    text = text.replaceAll(value, name);
  }
  text = text
    .replace(/"(token|create_id|sig)":"[\w-]{20,}"/g, '"$1":"<random>"')
    .replace(/\b(1[789]|2\d)\d{8}\b/g, (n) => (n === "1764719000" ? n : "<time>"));
  // Several senders work side by side.
  const at = text.indexOf("push ttl");
  const woken = text
    .slice(at)
    .split("\npush ")
    .map((l) => l.replace(/^push /, ""));
  const got = `${text.slice(0, at)}${woken.sort().join("\n")}\n`;

  if (process.env.RECORD_ANSWERS) {
    writeFileSync(process.env.RECORD_ANSWERS, got);
    return;
  }
  // The two things a gateway says about what is new, in members that the old SDK does not look for.
  const news = [/,"opt_in_categories":\["zap","quote","post"\]/g, /,"max_authors":50/g];
  for (const said of news) {
    expect(got).toMatch(said);
  }
  const without = news.reduce((t, said) => t.replace(said, ""), got);
  expect(without).toBe(readFileSync(file("answers.txt"), "utf8"));
});
