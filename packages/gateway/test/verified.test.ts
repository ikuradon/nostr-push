/** A signature is checked once, and nothing passes for an event that was checked. */
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { expect, it } from "vitest";
import { Verifier } from "../src/verified.ts";
import { note } from "./support/harness.ts";

const event = note(TEST_SECRET_KEYS.bob, [["p", TEST_PUBKEYS.alice]], "the real one");
/** As it comes from another relay: equal, but not the same object. */
const copy = () => structuredClone(event);

it("copies of an event cost one check", () => {
  const v = new Verifier();
  expect([copy(), copy(), copy()].map(v.holds)).toEqual([true, true, true]);
  expect(v.checks).toBe(1);
});

it("a forged event with its id neither passes nor keeps the real one out, whichever comes first", () => {
  const forged = [
    { ...event, content: "something else" },
    { ...event, pubkey: TEST_PUBKEYS.carol },
    { ...event, sig: event.sig.replace(/^../, (x) => (x === "00" ? "01" : "00")) },
  ];
  const v = new Verifier();
  expect(forged.map(v.holds)).toEqual([false, false, false]);
  expect(v.holds(copy())).toBe(true);
  // The last one is the real event but for a signature that nobody reads any more.
  expect(forged.map(v.holds)).toEqual([false, false, true]);
});
