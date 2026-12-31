/** Categories a client has to name (`opt_in_categories`, NIP-WP "Preferences"), end to end. */
import type { NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryClass } from "../src/intake.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const A = TEST_PUBKEYS.alice;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

/** Registers a phone of alice's; `said` is what it rang for. */
const phone = async (name: string, preferences?: Record<string, unknown>) => {
  const sub = await h.subscribe(alice, await h.push.device(name), {
    ...(preferences ? { preferences } : {}),
  });
  const said = () => Object.fromEntries(h.push.for(name).map((p) => [p.id, p.category]));
  return { sub, said };
};

const judged = async (subs: { id: string }[], events: NostrEvent[]): Promise<void> => {
  const { store } = h.gateway;
  await waitFor(
    () =>
      subs.every((s) => events.every((e) => store.isSeen(s.id, e.id))) && store.queueDepth() === 0,
  );
};

describe("quotes", () => {
  it("ring as quotes for whoever named them, and as mentions for everybody else", async () => {
    await h.start();
    const res = await fetch(`http://127.0.0.1:${h.gateway.port}/.well-known/nostr-push.json`);
    const { preferences } = (await res.json()) as { preferences: Record<string, string[]> };
    expect(preferences.opt_in_categories).toEqual(["quote"]);
    expect(preferences.categories).not.toContain("quote");

    const before = await phone("before");
    const both = await phone("both", { categories: ["mention", "quote"] });
    const only = await phone("only", { categories: ["quote"] });
    const follows = await phone("follows", {
      categories: ["mention", "quote"],
      from: { quote: "follows" },
    });
    expect(before.sub.preferences.categories).not.toContain("quote");
    expect(only.sub.preferences.categories).toEqual(["quote"]);
    await h.ready();

    const mine = "1".repeat(64);
    const quote = note(bob, [
      ["q", mine, "", A],
      ["p", A],
    ]);
    const mention = note(bob, [["p", A]]);
    h.relay.publish(quote);
    h.relay.publish(mention);
    await judged([before.sub, both.sub, only.sub, follows.sub], [quote, mention]);

    expect(before.said()).toEqual({ [quote.id]: "mention", [mention.id]: "mention" });
    expect(both.said()).toEqual({ [quote.id]: "quote", [mention.id]: "mention" });
    expect(only.said()).toEqual({ [quote.id]: "quote" });
    expect(follows.said()).toEqual({ [mention.id]: "mention" });
    // A second that a push waited is taken off its TTL, so that is looked at where it comes from.
    expect(deliveryClass("quote")).toEqual({ ttl: 86400, urgency: "high" });
    expect(new Set(h.push.deliveries.map((d) => d.headers.urgency))).toEqual(new Set(["high"]));
  });
});
