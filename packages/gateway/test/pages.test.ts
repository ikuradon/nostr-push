/** Coming back to a relay that cuts its answers: the older events are asked on for (GUIDE §1.13). */
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ConfigInput } from "../src/config.ts";
import { createHarness, type Harness, sleep, waitFor } from "./support/harness.ts";

const { bob } = TEST_SECRET_KEYS;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

/** Registered people who were caught up when the gateway stopped `ago` seconds before now. */
const people = async (n: number, ago: number, over: ConfigInput) => {
  await h.start(over);
  const out = [];
  for (let i = 0; i < n; i++) {
    const sk = generateSecretKey();
    const s = await h.subscribe(sk, await h.push.device(`d${i}`), {
      preferences: { categories: ["mention"], public_mute_list: false },
    });
    out.push({ id: s.id, pk: getPublicKey(sk), device: `d${i}` });
  }
  await h.ready();
  await h.gateway.stop();
  return { out, back: () => backdate(ago) };
};

/** As if the last sign of life and the registration were `ago` seconds old. */
const backdate = (ago: number) => {
  const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(h.dbPath);
  const at = unixNow() - ago;
  db.prepare("UPDATE subscriptions SET created_at = ?").run(at);
  db.prepare("UPDATE checkpoints SET checkpoint = ?").run(at);
  db.close();
  return at;
};

const mention = (pk: string, at: number, content: string): NostrEvent =>
  finalizeEvent({ kind: 1, created_at: at, tags: [["p", pk]], content }, bob);

const told = (device: string) => h.push.for(device).map((p) => p.id);
const seen = (id: string, events: NostrEvent[]) =>
  events.filter((e) => h.gateway.store.isSeen(id, e.id)).length;
const pages = () => h.relay.reqs.filter((r) => r.subId.startsWith("pg:"));
const limits = (limitation: Record<string, number>): ConfigInput => ({
  timing: { probeIntervalSeconds: 3600, burstLimit: 10000 },
  reqPlanning: { limits: { [h.relay.url]: limitation } },
});

it("3,000 events of an outage arrive from a relay that returns 500 at once", async () => {
  h.relay.maxLimit = 500;
  const over = limits({ max_limit: 500 });
  const { out, back } = await people(3, 3000, over);
  const at = back();
  const events = Array.from({ length: 3000 }, (_, i) =>
    mention(out[i % 3]?.pk as string, at + 1 + Math.floor(i / 2), `missed ${i}`),
  );
  for (const e of events) {
    h.relay.store(e);
  }
  await h.start(over);
  await waitFor(() => h.gateway.health().ok, 40000, "caught up");
  expect(out.reduce((n, p) => n + seen(p.id, events), 0)).toBe(3000);
  expect(out.map((p) => h.gateway.store.getGap(p.id))).toEqual([null, null, null]);
}, 60000);

it("nothing of the second in which the relay cut its answer is lost, and nothing rings twice", async () => {
  h.relay.maxLimit = 5;
  const over = limits({ max_limit: 5 });
  const { out, back } = await people(1, 600, over);
  const [alice] = out as [{ id: string; pk: string; device: string }];
  const at = back();
  // Three in each second, so that every cut is in the middle of one.
  const events = Array.from({ length: 12 }, (_, i) =>
    mention(alice.pk, at + 10 + Math.floor(i / 3), `missed ${i}`),
  );
  events.forEach((e) => void h.relay.store(e));
  await h.start(over);
  await h.ready();
  await waitFor(() => told("d0").length === 12);
  expect(told("d0").sort()).toEqual(events.map((e) => e.id).sort());
  expect(pages().length).toBeLessThanOrEqual(5);
  expect(h.relay.openSubs()[0]?.subs.filter((s) => s.subId.startsWith("pg:"))).toEqual([]);
});

it("what comes meanwhile rings at once, and a crash before the last answer loses nothing", async () => {
  h.relay.maxLimit = 4;
  const over = limits({ max_limit: 4 });
  const { out, back } = await people(1, 600, over);
  const [alice] = out as [{ id: string; pk: string; device: string }];
  const at = back();
  const events = Array.from({ length: 10 }, (_, i) =>
    mention(alice.pk, at + 10 + i, `missed ${i}`),
  );
  events.forEach((e) => void h.relay.store(e));
  h.relay.holdReqs = (id) => id.startsWith("pg:");
  await h.start(over);
  await waitFor(() => h.relay.held.length === 1);
  const fresh = mention(alice.pk, unixNow(), "just now");
  h.relay.publish(fresh);
  await waitFor(() => told("d0").includes(fresh.id));
  expect(h.gateway.health().ok).toBe(false);
  expect(h.gateway.store.getCheckpoint(alice.id, h.relay.url, "public", "anon")).toBe(at);

  h.relay.holdReqs = undefined;
  await h.restart(over);
  await h.ready();
  await waitFor(() => events.every((e) => told("d0").includes(e.id)));
  expect(new Set(told("d0")).size).toBe(told("d0").length);
});

it("what five more answers do not reach is a gap up to there, for a single user as well", async () => {
  h.relay.maxLimit = 3;
  const over = limits({ max_limit: 3 });
  const { out, back } = await people(1, 600, over);
  const [alice] = out as [{ id: string; pk: string; device: string }];
  const at = back();
  const events = Array.from({ length: 20 }, (_, i) =>
    mention(alice.pk, at + 10 + i, `missed ${i}`),
  );
  events.forEach((e) => void h.relay.store(e));
  await h.start(over);
  await h.ready();
  // Three, and two new ones in each of five more answers.
  await waitFor(() => told("d0").length === 13);
  expect(pages()).toHaveLength(5);
  expect(h.gateway.store.getGap(alice.id)).toEqual({ from: at, until: at + 10 + 7 });
});

it("a refused question is asked again after a pause, from the same point", async () => {
  h.relay.maxLimit = 4;
  const over = { ...limits({ max_limit: 4 }) };
  over.timing = { ...over.timing, reqTimeoutSeconds: 1 };
  const { out, back } = await people(1, 600, over);
  const [alice] = out as [{ id: string; pk: string; device: string }];
  const at = back();
  const events = Array.from({ length: 9 }, (_, i) => mention(alice.pk, at + 10 + i, `missed ${i}`));
  events.forEach((e) => void h.relay.store(e));
  h.relay.holdReqs = (id) => id.startsWith("pg:");
  await h.start(over);
  await waitFor(() => h.relay.held.length === 1);
  h.relay.closeSubs("pg:", "rate-limited: slow down");
  await sleep(300);
  expect(h.gateway.store.getCheckpoint(alice.id, h.relay.url, "public", "anon")).toBe(at);
  h.relay.holdReqs = undefined;
  await h.ready();
  await waitFor(() => told("d0").length === 9);
  expect(h.gateway.store.getGap(alice.id)).toBeNull();
});
