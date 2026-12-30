/** Many people at one outside relay, and one who was away for long (GUIDE §1.8, §1.14). */
import { randomBytes } from "node:crypto";
import { finalizeEvent, generateSecretKey, getPublicKey, unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import type { SubscriptionRow } from "../src/db.ts";
import { createHarness, type Harness, sleep, waitFor } from "./support/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

/** The harness's relay, not as the gateway's own but as one everybody asked for (`fallback`). */
const on = (limitation: Record<string, number>, over: ConfigInput = {}): ConfigInput => ({
  attachedRelays: [],
  watchExternal: true,
  operatorContact: "mailto:admin@example.com",
  fallbackRelays: [h.relay.url],
  capacity: { maxSubscriptions: 0 },
  reqPlanning: { limits: { [h.relay.url]: limitation } },
  ...over,
});

const register = (sk: Uint8Array, device: string) =>
  h.push.device(device).then((d) =>
    h.subscribe(sk, d, {
      preferences: { categories: ["mention"], public_mute_list: false },
      relays: { attached: false, fallback: true },
    }),
  );

/** Puts people into the database who look like one registered over HTTP. */
const people = async (n: number): Promise<SubscriptionRow[]> => {
  const s = await register(generateSecretKey(), "phone");
  const { store } = h.gateway;
  const like = store.getSubscription(s.id) as SubscriptionRow;
  store.deleteSubscription(s.id);
  const rows = Array.from({ length: n }, (_, i) => ({
    ...like,
    id: `sub-${i}`,
    pubkey: randomBytes(32).toString("hex"),
    endpoint: `${like.endpoint}?${i}`,
  }));
  store.tx(() => {
    for (const r of rows) {
      store.insertSubscription(r);
      store.initCheckpoint(r.id, h.relay.url, "public", "anon-b", r.created_at);
    }
  });
  return rows;
};

const states = (rows: SubscriptionRow[]) => {
  const n: Record<string, number> = {};
  for (const r of rows) {
    const s = h.gateway.diagnostics(r).relays[0]?.state.public as string;
    n[s] = (n[s] ?? 0) + 1;
  }
  return n;
};

it.each([
  // 1,000 people in a question of 67,524 bytes.
  { bytes: 131072, watched: 3000 },
  // What many relays take: 966 people in a question.
  { bytes: 65535, watched: 2898 },
])(
  "a relay with 8 subscriptions and messages of $bytes bytes: $watched of 5,000 people",
  async ({ bytes, watched }) => {
    const limits = on({ max_subscriptions: 8, max_filters: 10, max_message_length: bytes });
    h.relay.maxSubs = 8;
    await h.start(limits);
    const rows = await people(5000);
    await h.restart(limits);
    await waitFor(() => states(rows)["caught-up"] === watched, 20000, "everybody who fits");
    expect(states(rows)).toEqual({ "caught-up": watched, "not-covered": 5000 - watched });

    // Those who fit stay when somebody comes; when one of them leaves, one who waits gets in.
    const inside = rows.filter(
      (r) => h.gateway.diagnostics(r).relays[0]?.state.public === "caught-up",
    );
    const late = await register(generateSecretKey(), "late");
    await sleep(500);
    expect(states(inside)).toEqual({ "caught-up": watched });
    expect(states([h.gateway.store.getSubscription(late.id) as SubscriptionRow])).toEqual({
      "not-covered": 1,
    });
    const [gone, ...stay] = inside as [SubscriptionRow, ...SubscriptionRow[]];
    h.gateway.store.deleteSubscription(gone.id);
    h.gateway.relays.remove(gone.id);
    const left = rows.filter((r) => r !== gone);
    await waitFor(() => states(left)["caught-up"] === watched, 20000, "one more");
    expect(states(stay)).toEqual({ "caught-up": watched - 1 });

    expect(h.relay.refusedReqs).toBe(0);
    expect(h.relay.peakSubs).toBeLessThanOrEqual(8);
  },
  60000,
);

it("5,000 events after three days away are three pushes and one summary", async () => {
  let clock = unixNow();
  h.relay.maxLimit = 1000;
  const limits = on(
    { max_limit: 1000 },
    { timing: { burstLimit: 3, burstWindowSeconds: 60, probeIntervalSeconds: 3600 } },
  );
  await h.start(limits, { now: () => clock });
  const alice = generateSecretKey();
  const { id } = await register(alice, "alice");
  const caughtUp = () =>
    states([h.gateway.store.getSubscription(id) as SubscriptionRow])["caught-up"] === 1;
  await waitFor(caughtUp);
  // As if the gateway had been away since.
  const since = clock - 3 * 86400;
  h.gateway.relays.stop();
  h.gateway.store.db.prepare("UPDATE subscriptions SET created_at = ?").run(since);
  h.gateway.store.db.prepare("UPDATE checkpoints SET checkpoint = ?").run(since);
  for (let i = 0; i < 5000; i++) {
    h.relay.store(
      finalizeEvent(
        {
          kind: 1,
          created_at: since + i * 50,
          tags: [["p", getPublicKey(alice)]],
          content: `missed ${i}`,
        },
        TEST_SECRET_KEYS.bob,
      ),
    );
  }
  await h.restart(limits, { now: () => clock });
  await waitFor(caughtUp, 40000, "caught up again");
  expect(h.gateway.store.getGap(id)).toBeNull();
  const got = () => h.push.for("alice");
  await waitFor(() => got().length === 3, 8000, "three pushes");
  clock += 61;
  await waitFor(() => got().length === 4, 8000, "the summary");
  clock += 61;
  await sleep(300);
  expect(got()).toHaveLength(4);
  expect(got()[3]).toEqual({ v: 1, to: getPublicKey(alice), sub: id, wake: true, count: 4997 });
}, 60000);
