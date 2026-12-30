/**
 * End-to-end: gateway ↔ in-process relay (NIP-42 + privileged reader allowlist) ↔ local push
 * service that verifies VAPID and decrypts RFC 8291 bodies.
 */
import {
  finalizeEvent,
  generateSecretKey,
  payloadSchema,
  unixNow,
  validate,
} from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_REFERENCES, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Harness, note, sleep, waitFor } from "./support/harness.ts";

const { alice, bob, carol } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;
const B = TEST_PUBKEYS.bob;

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.close();
});

describe("integration", () => {
  it("public reply → push with preview", async () => {
    await h.start();
    const dev = await h.push.device("alice-phone");
    const sub = await h.subscribe(alice, dev);
    await h.ready();

    const root = note(alice, [], "my note");
    h.relay.publish(root);
    const reply = note(
      bob,
      [
        ["e", root.id, "", "root", A],
        ["p", A],
      ],
      "Thanks, that fixed it!",
    );
    h.relay.publish(reply);

    const [p] = await waitFor(() =>
      h.push.for("alice-phone").length ? h.push.for("alice-phone") : undefined,
    );
    expect(p).toEqual({
      v: 1,
      to: A,
      sub: sub.id,
      id: reply.id,
      relay: h.relay.url,
      kind: 1,
      category: "reply",
      created_at: reply.created_at,
      from: B,
      preview: "Thanks, that fixed it!",
    });
    expect(validate(payloadSchema, p).ok).toBe(true);
    const d = h.push.deliveries[0];
    expect(d?.headers.urgency).toBe("high");
    expect(d?.headers.ttl).toBe("86400");
    // Padded to a multiple of 256 within the 2400-byte budget (86-byte header + 16-byte tag).
    expect(((d?.bodyLength ?? 0) - 102) % 256).toBe(0);
    // The author's own note never notifies.
    expect(h.push.for("alice-phone")).toHaveLength(1);
  });

  it("two recipients with different access", async () => {
    await h.start({ privilegedPublicKinds: [1] });
    const da = await h.push.device("alice");
    const db = await h.push.device("bob");
    await h.subscribe(alice, da, { preferences: { categories: ["mention", "reply"] } });
    await h.subscribe(bob, db, { preferences: { categories: ["mention", "reply"] } });
    await h.ready();

    // Restricted to alice by the relay's policy; tags both.
    const restricted = note(
      carol,
      [
        ["acl", A],
        ["p", A],
        ["p", B],
      ],
      "members only",
    );
    h.relay.publish(restricted);
    const pa = await waitFor(() => h.push.for("alice")[0]);
    expect(pa).toMatchObject({ id: restricted.id, category: "mention", kind: 1 });
    // Not anonymously readable: no from, no preview.
    expect(pa).not.toHaveProperty("from");
    expect(pa).not.toHaveProperty("preview");

    // A public mention reaches both, once each, although it arrives on both connections.
    const pub = note(
      carol,
      [
        ["p", A],
        ["p", B],
      ],
      "hello both",
    );
    h.relay.publish(pub);
    await waitFor(() => h.push.for("bob").length === 1 && h.push.for("alice").length === 2);
    await sleep(300);
    expect(h.push.for("bob")).toEqual([
      expect.objectContaining({ id: pub.id, preview: "hello both", from: TEST_PUBKEYS.carol }),
    ]);
    expect(h.push.for("alice").map((p) => p.id)).toEqual([restricted.id, pub.id]);
    // Ordinary (anonymous) access is unchanged: the restricted event was never served anonymously.
    expect(
      h.relay.reqs.some(
        (r) =>
          r.authed === undefined &&
          r.filters.some((f) => (f.kinds as number[] | undefined)?.includes(1059)),
      ),
    ).toBe(false);
  });

  it("DM gift wrap → generic push", async () => {
    await h.start();
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev, { preferences: { categories: ["dm", "reply"] } });
    await h.ready();
    const wrap = finalizeEvent(
      {
        kind: 1059,
        created_at: unixNow() - 86400, // NIP-59 randomised timestamp
        tags: [["p", A]],
        content: "opaque-ciphertext",
      },
      generateSecretKey(),
    );
    h.relay.publish(wrap);
    const p = await waitFor(() => h.push.for("alice")[0]);
    expect(p).toEqual({
      v: 1,
      to: A,
      sub: sub.id,
      id: wrap.id,
      relay: h.relay.url,
      kind: 1059,
      category: "dm",
    });
    const diag = await h.bearer(sub.token, "GET", `/subscriptions/${sub.id}/relays`);
    expect(diag.body).toMatchObject({
      readiness: { public: "ok", dm: "ok" },
      relays: [
        {
          url: h.relay.url,
          sources: ["attached"],
          state: { public: "caught-up", dm: "caught-up" },
        },
      ],
    });
  });

  it("restart during catch-up neither loses nor repeats pushes", async () => {
    await h.start();
    const dev = await h.push.device("alice");
    await h.subscribe(alice, dev);
    await h.ready();
    await h.gateway.stop();

    // Written while the gateway is down.
    const missed = Array.from({ length: 5 }, (_, i) => note(bob, [["p", A]], `missed ${i}`));
    for (const e of missed) {
      h.relay.store(e);
    }

    // Crash after two commits during the catch-up replay.
    const gw = await h.start();
    const orig = gw.intake.process.bind(gw.intake);
    let committed = 0;
    gw.intake.process = async (ctx, e) => {
      if (committed >= 2) {
        throw new Error("simulated crash");
      }
      const r = await orig(ctx, e);
      committed++;
      return r;
    };
    await waitFor(() => committed >= 2 && h.push.for("alice").length >= 2);
    await sleep(300);
    await h.gateway.stop();

    await h.start();
    await waitFor(() => h.push.for("alice").length >= 5, 8000, "5 pushes");
    await sleep(500);
    const ids = h.push.for("alice").map((p) => p.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids)).toEqual(new Set(missed.map((e) => e.id)));
  });

  it("410 → gone → revive with catch-up", async () => {
    await h.start();
    const dev = await h.push.device("alice-old");
    const sub = await h.subscribe(alice, dev);
    await h.ready();

    h.push.status.set("alice-old", 410);
    h.relay.publish(note(bob, [["p", A]], "first"));
    await waitFor(async () => {
      const l = await h.nip98(alice, "GET", "/subscriptions");
      return (l.body?.subscriptions as { status: string }[] | undefined)?.[0]?.status === "gone";
    });
    expect(
      (await h.bearer(sub.token, "POST", `/subscriptions/${sub.id}/renew`, {})).body,
    ).toMatchObject({ error: "gone" });

    // Nothing is sent while gone.
    const attempts = h.push.attempts.length;
    const whileGone = note(bob, [["p", A]], "while gone");
    h.relay.publish(whileGone);
    await sleep(500);
    expect(h.push.attempts.length).toBe(attempts);

    // Revive by replacing the endpoint (same origin → bearer).
    const fresh = await h.push.device("alice-new");
    const put = await h.bearer(sub.token, "PUT", `/subscriptions/${sub.id}/endpoint`, {
      endpoint: fresh.endpoint,
      keys: fresh.keys,
      vapid_public_key: h.vapid.publicKey,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ status: "active" });
    const p = await waitFor(() => h.push.for("alice-new")[0]);
    expect(p).toMatchObject({ id: whileGone.id, sub: sub.id });
  });

  it("413 → one wake-only retry; storm coalescing → one counted wake", async () => {
    // A window wide enough that a burst published under load stays in one window.
    await h.start({ timing: { burstLimit: 2, burstWindowSeconds: 2 } });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev);
    await h.ready();

    h.push.status.set("alice", 413);
    h.relay.publish(note(bob, [["p", A]], "x".repeat(200)));
    await waitFor(() => h.push.attempts.filter((a) => a.device === "alice").length >= 2);
    h.push.status.delete("alice");
    await sleep(2100);

    for (let i = 0; i < 5; i++) {
      h.relay.publish(note(bob, [["p", A]], `burst ${i}`));
    }
    await waitFor(() => h.push.for("alice").some((p) => p.wake === true), 8000, "coalesced wake");
    const ps = h.push.for("alice");
    expect(ps.filter((p) => p.id !== undefined)).toHaveLength(2);
    expect(ps.find((p) => p.wake)).toEqual({ v: 1, to: A, sub: sub.id, wake: true, count: 3 });
  });

  it("reactions never hold back a reply: two classes, each with its own summary", async () => {
    let clock = unixNow();
    await h.start({ timing: { burstLimit: 3, burstWindowSeconds: 60 } }, { now: () => clock });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev);
    await h.ready();
    const got = (key: string) => h.push.for("alice").filter((p) => p[key] !== undefined);

    const mine = note(alice, [], "my note");
    for (let i = 0; i < 5; i++) {
      const tags = [
        ["e", mine.id],
        ["p", A],
      ];
      h.relay.publish(note(bob, tags, `+${i}`, clock, i === 0 ? 6 : 7));
    }
    await waitFor(() => got("id").length === 3, 8000, "three taps");
    const replyTags = [
      ["e", mine.id, "", "root", A],
      ["p", A],
    ];
    const replies = Array.from({ length: 6 }, (_, i) => note(bob, replyTags, `reply ${i}`, clock));
    for (const e of replies) {
      h.relay.publish(e);
    }
    await waitFor(() => got("id").length === 6, 8000, "three replies next to the full taps");
    // Sent side by side, so they arrive in any order.
    const arrived = got("id").slice(3);
    expect(arrived.map((p) => p.id).sort()).toEqual(
      replies
        .slice(0, 3)
        .map((e) => e.id)
        .sort(),
    );
    expect(got("wake")).toEqual([]);

    clock += 61;
    await waitFor(() => got("wake").length === 2, 8000, "one summary for each class");
    expect(got("wake").sort((a, b) => Number(a.count) - Number(b.count))).toEqual([
      { v: 1, to: A, sub: sub.id, wake: true, count: 2 },
      { v: 1, to: A, sub: sub.id, wake: true, count: 3 },
    ]);
    // Told: nothing is counted twice afterwards.
    clock += 61;
    await sleep(100);
    expect(got("wake")).toHaveLength(2);
  });

  it("the preview of a post is one readable line", async () => {
    await h.start();
    await h.subscribe(alice, await h.push.device("alice"));
    await h.ready();
    h.relay.publish(
      note(
        bob,
        [["p", A]],
        `${TEST_REFERENCES.nprofile}\n\nlook at \u202egnp.exe ${TEST_REFERENCES.nevent}`,
      ),
    );
    const p = await waitFor(() => h.push.for("alice")[0]);
    expect(p.preview).toBe("@npub1lyc… look at gnp.exe nevent1qqs…");
    expect(validate(payloadSchema, p).ok).toBe(true);
  });

  it("an expired post does not ring, nor one that expires on its way (NIP-40)", async () => {
    let clock = unixNow();
    await h.start({}, { now: () => clock });
    const dev = await h.push.device("alice");
    await h.subscribe(alice, dev);
    await h.ready();
    const until = (at: number | string, content: string) =>
      note(
        bob,
        [
          ["p", A],
          ["expiration", String(at)],
        ],
        content,
        clock,
      );

    const odd = until("soon", "no time at all: never expires");
    const short = until(clock + 300, "good for five minutes");
    for (const e of [until(clock - 1, "over"), until(clock, "over now"), odd, short]) {
      h.relay.publish(e);
    }
    await waitFor(() => h.push.for("alice").length >= 2);
    // The push service drops it at the same moment for a phone that is off.
    expect(new Map(h.push.deliveries.map((d) => [d.payload.id, d.headers.ttl]))).toEqual(
      new Map([
        [odd.id, "86400"],
        [short.id, "300"],
      ]),
    );

    // The push service is down until the first of these two is over.
    h.push.status.set("alice", 500);
    const lasting = note(bob, [["p", A]], "lasting", clock);
    h.relay.publish(until(clock + 60, "over before the retry"));
    h.relay.publish(lasting);
    await waitFor(() => h.push.attempts.filter((a) => a.status === 500).length === 2);
    h.push.status.delete("alice");
    clock += 61;
    await waitFor(() => h.push.for("alice").length >= 3);
    await sleep(100);
    expect(
      h.push
        .for("alice")
        .slice(2)
        .map((p) => p.id),
    ).toEqual([lasting.id]);
  });

  it("leases: one expiring push before expiry, deletion at expiry", async () => {
    let clock = unixNow();
    await h.start({}, { now: () => clock });
    const dev = await h.push.device("alice");
    const sub = await h.subscribe(alice, dev, { expires_at: clock + 3600 });
    expect(sub.expires_at).toBe(clock + 3600);
    h.gateway.maintenance();
    h.gateway.maintenance();
    const p = await waitFor(() => h.push.for("alice")[0]);
    expect(p).toEqual({ v: 1, to: A, sub: sub.id, expiring: sub.expires_at });
    await sleep(200);
    expect(h.push.for("alice")).toHaveLength(1);
    clock += 3601;
    h.gateway.maintenance();
    expect((await h.bearer(sub.token, "POST", `/subscriptions/${sub.id}/renew`, {})).status).toBe(
      404,
    );
  });
});
