/** Which relays a registration is watched on, and the settings that decide it. */
import {
  fillPreferences,
  fillRelays,
  type NostrEvent,
  type RelaysInput,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, loadConfig } from "../src/config.ts";
import { blockedRelays, isBlocked } from "../src/relay/blocked.ts";
import { watchedRelays } from "../src/relay/sources.ts";
import { note } from "./support/harness.ts";

const config = {
  attachedRelays: ["wss://own.example.com/"],
  watchExternal: true,
  externalDm: false,
  fallbackRelays: ["wss://common.example.com/"],
  blockedRelays: blockedRelays([]),
  allowInsecureEndpoints: false,
  limits: { ...DEFAULT_LIMITS, max_read_relays: 2 },
  zaps: false,
  posts: false,
};
const listed = (kind: number, tags: string[][]): NostrEvent =>
  note(TEST_SECRET_KEYS.alice, tags, "", 1000, kind);
const relayList = (...urls: string[]) =>
  listed(
    10002,
    urls.map((u) => ["r", u]),
  );

const read = (
  relays: RelaysInput,
  lists: NostrEvent[],
  over: Partial<typeof config> = {},
  categories: ("reply" | "dm")[] = ["reply"],
) => {
  const { watch, leftOut } = watchedRelays(
    {
      preferences: fillPreferences(
        { categories },
        { categories, from: ["all"], mutes: [], private_mutes: false },
      ),
      relays: fillRelays({ attached: false, ...relays }),
    },
    (kind) => lists.find((l) => l.kind === kind),
    { ...config, ...over },
  );
  return {
    watch: Object.fromEntries([...watch].map(([url, w]) => [url, w.sources])),
    leftOut: Object.fromEntries([...leftOut].map(([url, l]) => [url, l.message])),
  };
};

describe("the relays of a registration", () => {
  it("are where its user reads, each once, in the order of the list", () => {
    const list = listed(10002, [
      ["r", "wss://writes.example.com", "write"],
      ["r", "WSS://B.example.com"],
      ["r", "wss://b.example.com/", "read"],
      ["r", "wss://a.example.com", "read"],
      ["r", "not a relay"],
    ]);
    expect(read({ nip65_read: true }, [list])).toEqual({
      watch: { "wss://b.example.com/": ["nip65_read"], "wss://a.example.com/": ["nip65_read"] },
      leftOut: {},
    });
  });

  it("no address inside a network, none without TLS; and these take nobody's place", () => {
    const list = relayList(
      "ws://a.example.com",
      "wss://192.168.1.1",
      "wss://[::1]:7777",
      "wss://b.example.com",
      "wss://c.example.com",
      "wss://d.example.com",
    );
    expect(read({ nip65_read: true }, [list])).toEqual({
      watch: { "wss://b.example.com/": ["nip65_read"], "wss://c.example.com/": ["nip65_read"] },
      leftOut: {
        "ws://a.example.com/": "relay URL must be wss:",
        "wss://192.168.1.1/": "private relay address",
        "wss://[::1]:7777/": "private relay address",
        "wss://d.example.com/": "this server watches the first 2 relays of a list",
      },
    });
  });

  it("what one source leaves out another may bring", () => {
    const list = relayList(
      "wss://a.example.com",
      "wss://b.example.com",
      "wss://common.example.com",
      "wss://own.example.com",
    );
    expect(read({ attached: true, nip65_read: true, fallback: true }, [list])).toEqual({
      watch: {
        "wss://own.example.com/": ["attached"],
        "wss://a.example.com/": ["nip65_read"],
        "wss://b.example.com/": ["nip65_read"],
        "wss://common.example.com/": ["fallback"],
      },
      leftOut: {},
    });
  });

  it("with an outside source on, relays of a list nobody asked for are shown, not read", () => {
    const list = relayList("wss://a.example.com");
    expect(read({ fallback: true }, [list])).toEqual({
      watch: { "wss://common.example.com/": ["fallback"] },
      leftOut: { "wss://a.example.com/": null },
    });
    // Without one nothing changes for a registration at an attached relay.
    expect(read({ attached: true }, [list])).toEqual({
      watch: { "wss://own.example.com/": ["attached"] },
      leftOut: {},
    });
  });

  it("those for messages only while the operator reads messages there", () => {
    const lists = [
      listed(10050, [["relay", "wss://m.example.com"]]),
      relayList("wss://a.example.com"),
    ];
    const relays = { dm_relays: true, nip65_read: true };
    expect(read(relays, lists, {}, ["dm"])).toEqual({
      watch: {},
      leftOut: { "wss://m.example.com/": null },
    });
    expect(read(relays, lists, { externalDm: true }, ["dm"]).watch).toEqual({
      "wss://m.example.com/": ["dm_relays"],
    });
  });
});

describe("the operator's settings", async () => {
  const vapid = await generateVapidKeys();
  const load = (env: Record<string, string>) => () =>
    loadConfig({
      GATEWAY_ORIGIN: "https://push.example.com",
      GATEWAY_SECRET_KEY: "11".repeat(32),
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:admin@example.com",
      LOG_SALT: "a-salt-of-sixteen-characters",
      ...env,
    });

  /** Without a contact and a list of push services the mode does not start. */
  const OUTSIDE = {
    WATCH_EXTERNAL: "1",
    OPERATOR_CONTACT: "mailto:admin@example.com",
    PUSH_ORIGINS: '[{"origin":"https://push.example.net"}]',
  };

  it("a gateway may live on outside relays alone", () => {
    expect(load({})).toThrow("ATTACHED_RELAYS is required");
    const c = load({
      ...OUTSIDE,
      FALLBACK_RELAYS: "wss://a.example.com, wss://A.example.com/ wss://b.example.com",
    })();
    expect(c).toMatchObject({
      attachedRelays: [],
      watchExternal: true,
      fallbackRelays: ["wss://a.example.com/", "wss://b.example.com/"],
      maxExternalRelays: 200,
      externalDm: false,
      dm: false,
      limits: { max_read_relays: 6 },
      // Bounds that an attached gateway does not have.
      capacity: { maxSubscriptions: 2000 },
      createsPerHour: { perClient: 10, perPushOrigin: 300 },
      userAgent: "nostr-push-gateway/0.1.0 (+https://push.example.com; mailto:admin@example.com)",
    });
  });

  it("without WATCH_EXTERNAL the others do nothing", () => {
    expect(
      load({
        ATTACHED_RELAYS: "wss://own.example.com",
        FALLBACK_RELAYS: "wss://a.example.com",
        EXTERNAL_DM: "1",
      })(),
    ).toMatchObject({
      watchExternal: false,
      fallbackRelays: [],
      externalDm: false,
      capacity: { maxSubscriptions: 0 },
      createsPerHour: { perClient: 0, perPushOrigin: 0 },
      userAgent: undefined,
    });
  });

  it("refuses what cannot work", () => {
    const outside = (env: Record<string, string>) => load({ ...OUTSIDE, ...env });
    expect(outside({ OPERATOR_CONTACT: "" })).toThrow("needs OPERATOR_CONTACT");
    expect(outside({ OPERATOR_CONTACT: "Admin (admin@example.com)" })).toThrow("without brackets");
    expect(outside({ PUSH_ORIGINS: "" })).toThrow("needs PUSH_ORIGINS");
    expect(
      outside({ FALLBACK_RELAYS: "wss://a.example.com", BLOCKED_RELAYS: "example.com" }),
    ).toThrow("BLOCKED_RELAYS names wss://a.example.com/");
    expect(outside({ BLOCKED_RELAYS: "*.example.com" })).toThrow("BLOCKED_RELAYS takes");
    expect(outside({ FALLBACK_RELAYS: "ws://a.example.com" })).toThrow("must be wss:");
    expect(outside({ FALLBACK_RELAYS: "wss://10.0.0.1" })).toThrow("private relay address");
    expect(
      outside({
        FALLBACK_RELAYS: "wss://a.example.com wss://b.example.com",
        MAX_EXTERNAL_RELAYS: "1",
      }),
    ).toThrow("more relays than MAX_EXTERNAL_RELAYS");
    expect(outside({ MAX_READ_RELAYS: "0" })).toThrow("MAX_READ_RELAYS");
    expect(outside({ EXTERNAL_DM: "1", DM_NOTIFICATIONS: "0" })).toThrow("contradicts");
  });
});

it("a relay that its operator had left out is not read under another spelling", () => {
  const blocked = blockedRelays([
    "wss://relay.example.com/team",
    "wss://query.example.com/?room=1",
    "host.example.com",
  ]);
  for (const url of [
    "wss://relay.example.com/team",
    "wss://relay.example.com/team/",
    "wss://relay.example.com//team",
    "wss://relay.example.com/team?x=1",
    "wss://relay.example.com/%74eam",
    "wss://relay.example.com./team",
    "wss://query.example.com/?room=1",
    "wss://below.host.example.com/any",
  ]) {
    expect(isBlocked(url, blocked), url).toBe(true);
  }
  for (const url of [
    "wss://relay.example.com/",
    "wss://relay.example.com/teams",
    "wss://relay.example.com/team/two",
    "wss://relay.example.com/%",
    "wss://query.example.com/?room=2",
  ]) {
    expect(isBlocked(url, blocked), url).toBe(false);
  }
});
