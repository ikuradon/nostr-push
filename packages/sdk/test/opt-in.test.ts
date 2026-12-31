/** `checkTappedPost`: a `post` names nobody, so its author has to be somebody the user named. */
import { finalizeEvent, getPublicKey, type NostrEvent } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { expect, it } from "vitest";
import { checkTappedPost } from "../src/index.ts";
import { verifyEvent } from "../src/verify.ts";

const { bob, carol } = TEST_SECRET_KEYS;
const READ = "wss://read.example.com/";
const event = (sk: Uint8Array, kind = 1): NostrEvent =>
  finalizeEvent({ kind, created_at: 1_764_719_990, tags: [], content: "hello" }, sk);
const post = event(bob);

const check = (e: NostrEvent, over: { from?: string; id?: string; kind?: number } = {}) =>
  checkTappedPost({ id: over.id ?? e.id, kind: over.kind ?? e.kind }, e, {
    fetchedFrom: over.from ?? READ,
    approvedRelays: [READ],
    authors: [getPublicKey(bob)],
    verify: verifyEvent,
  });

it("takes what somebody named wrote, from a relay the user approved", async () => {
  for (const kind of [1, 6, 16, 1111, 30023]) {
    expect(await check(event(bob, kind)), `${kind}`).toEqual({ ok: true });
  }
});

it("takes nothing else", async () => {
  const reason = async (...args: Parameters<typeof check>) => {
    const r = await check(...args);
    return r.ok ? "ok" : r.reason;
  };
  expect(await reason(post, { from: "wss://other.example.com/" })).toBe("relay");
  expect(await reason(post, { id: event(carol).id })).toBe("id");
  // Bob's name on what carol wrote.
  const forged = { ...event(carol), pubkey: post.pubkey };
  expect(await reason(forged)).toBe("signature");
  expect(await reason({ ...post, content: "bye" })).toBe("signature");
  expect(await reason(event(carol))).toBe("recipient");
  expect(await reason(post, { kind: 6 })).toBe("kind");
  expect(await reason(event(bob, 7))).toBe("category");
});
