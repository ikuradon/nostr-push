/** Outside relays and people who have theirs read (GUIDE §1.14). */
import {
  type Diagnostics,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  type Settings,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach } from "vitest";
import type { ConfigInput } from "../../src/config.ts";
import { createHarness, type Harness, note, waitFor } from "./harness.ts";
import { TestRelay } from "./relay.ts";

/** Settings of a gateway that lives on outside relays alone. */
export const on = (over: ConfigInput = {}): ConfigInput => ({
  attachedRelays: [],
  watchExternal: true,
  operatorContact: "mailto:admin@example.com",
  createsPerHour: { perClient: 0, perPushOrigin: 0 },
  ...over,
  // All of them are on one host here.
  guest: { connectionsPerHost: 100, newRelaysPerHour: 100, ...over.guest },
});

export const listOf = (
  sk: Uint8Array,
  urls: (TestRelay | string)[],
  at = unixNow(),
  kind = 10002,
): NostrEvent =>
  finalizeEvent(
    {
      kind,
      created_at: at,
      tags: urls.map((r) => [kind === 10002 ? "r" : "relay", typeof r === "string" ? r : r.url]),
      content: "",
    },
    sk,
  );

export interface Person extends Settings {
  token: string;
  sk: Uint8Array;
  pk: string;
  device: string;
}

export const mention = (p: Pick<Person, "pk">, content = "hello", when = unixNow()) =>
  note(TEST_SECRET_KEYS.bob, [["p", p.pk]], content, when);

/** The people that open questions of a relay name. */
export const asked = (r: TestRelay): string[] =>
  r
    .openSubs()
    .flatMap((c) => c.subs)
    .flatMap((s) => s.filters)
    .flatMap((f) => (f["#p"] as string[] | undefined) ?? []);

/** A harness and any number of relays for each test of a file. */
export const outsideWorld = () => {
  let h: Harness;
  let relays: TestRelay[];
  let count = 0;
  beforeEach(async () => {
    h = await createHarness();
    relays = [];
  });
  afterEach(async () => {
    await h.close();
    await Promise.all(relays.map((r) => r.stop()));
  });

  const relay = async (): Promise<TestRelay> => {
    const r = new TestRelay();
    await r.start();
    relays.push(r);
    return r;
  };
  /** Somebody who has the relays of their own list read. */
  const person = async (
    urls: (TestRelay | string)[],
    extra: Record<string, unknown> = {},
  ): Promise<Person> => {
    const sk = generateSecretKey();
    const device = `phone${++count}`;
    const s = await h.subscribe(sk, await h.push.device(device), {
      preferences: { categories: ["reply", "mention"], public_mute_list: false },
      relays: { nip65_read: true },
      lists: [listOf(sk, urls)],
      ...extra,
    });
    return { ...s, sk, pk: getPublicKey(sk), device };
  };
  const diagnostics = async (p: Person): Promise<Diagnostics> =>
    (await h.bearer(p.token, "GET", `/subscriptions/${p.id}/relays`)).body as never;
  const at = async (p: Person, r: TestRelay | string) =>
    (await diagnostics(p)).relays.find((o) => o.url === (typeof r === "string" ? r : r.url));
  const covered = (p: Person, r: TestRelay) =>
    waitFor(async () => (await at(p, r))?.state.public === "caught-up", 8000, "caught up");
  const told = (p: Person) => h.push.for(p.device).map((x) => x.id);
  return {
    get h(): Harness {
      return h;
    },
    next: () => ++count,
    relay,
    person,
    diagnostics,
    at,
    covered,
    told,
  };
};
