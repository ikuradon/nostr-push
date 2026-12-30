/** When an outside relay is asked again: the times of the attempts, on a fake clock (GUIDE §1.14). */
import { expect, it } from "vitest";
import { isRefusal, Patience } from "../src/relay/patience.ts";

const HOUR = 3600;
const DAY = 86400;
const REFUSED = { state: "rejected", message: "blocked: not you" };

/** A relay that `answer`s each attempt in some way, and how long after each the next one comes. */
const waits = (
  attempts: number,
  answer: (p: Patience, attempt: number) => void,
  { known = true, chance = 0 } = {},
): number[] => {
  let now = 1_000_000;
  const p = new Patience(
    known,
    () => now,
    () => chance,
  );
  return Array.from({ length: attempts }, (_, i) => {
    const at = now;
    answer(p, i);
    // The clock looks every second.
    now = Math.max(now, Math.ceil(p.until));
    return now - at;
  });
};

it("a refusal: 30 seconds, doubling to an hour, once a day from the tenth on", () => {
  const refuse = (p: Patience) => p.refused(REFUSED);
  expect(waits(12, refuse)).toEqual([30, 60, 120, 240, 480, 960, 1920, HOUR, HOUR, DAY, DAY, DAY]);
  // By chance up to a quarter longer, and never earlier.
  expect(waits(1, refuse, { chance: 0.999 })).toEqual([38]);
});

it("Retry-After is waited for, up to a day, and never shortens the wait", () => {
  const after = (s: number) => waits(1, (p) => p.refused(REFUSED, s))[0];
  expect([after(5), after(600), after(7 * DAY)]).toEqual([30, 600, DAY]);
});

it("the row of refusals ends with answers for as long as the last wait was", () => {
  let now = 0;
  const p = new Patience(
    true,
    () => now,
    () => 0,
  );
  const next = () => {
    const from = now;
    p.refused(REFUSED);
    // What was on its way is refused as well, and counts once.
    p.refused(REFUSED);
    now = p.until;
    return now - from;
  };
  expect([next(), next(), next()]).toEqual([30, 60, 120]);
  // It takes a question or two, and refuses again.
  now += 60;
  p.answered();
  expect(next()).toBe(240);
  now += 240;
  p.answered();
  expect(next()).toBe(30);
});

it("a relay that is away: after a second, doubling to an hour, once a day after three days", () => {
  const all = waits(100, (p) => p.missed());
  expect(all.slice(0, 14)).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, HOUR, HOUR]);
  const daily = all.indexOf(DAY);
  expect(all.slice(0, daily).reduce((a, b) => a + b)).toBeGreaterThanOrEqual(3 * DAY);
  expect(all.slice(0, daily - 1).reduce((a, b) => a + b)).toBeLessThan(3 * DAY);
  expect(new Set(all.slice(daily))).toEqual(new Set([DAY]));
});

it("a connection that holds for a while begins anew, one that is dropped at once does not", () => {
  let now = 1000;
  const p = new Patience(
    true,
    () => now,
    () => 0,
  );
  const lasting = (seconds: number, answers = true) => {
    p.opened();
    if (answers) {
      p.answered();
    }
    now += seconds;
    p.missed();
    const wait = p.until - now;
    now = p.until;
    return wait;
  };
  expect([lasting(5), lasting(5), lasting(5), lasting(60), lasting(5)]).toEqual([1, 2, 4, 1, 2]);
  // A relay that ends every connection after a minute.
  expect([lasting(60), lasting(60), lasting(60)]).toEqual([1, 1, 1]);
  // One that takes connections and says nothing.
  expect([lasting(60, false), lasting(60, false)]).toEqual([2, 4]);
});

it("an address that never answers like a relay is tried three times, then once a day", () => {
  const never = { known: false };
  expect(waits(5, (p) => p.missed(), never)).toEqual([30, 60, DAY, DAY, DAY]);
  // A web server that says 403 to everybody is no relay either.
  expect(waits(4, (p) => p.refused(REFUSED), never)).toEqual([30, 60, DAY, DAY]);
});

it("the words of a refusal, and what is none", () => {
  for (const text of [
    "blocked: you are banned",
    "rate-limited: slow down",
    "restricted: members only",
    "ERROR: you are being rate limited",
  ]) {
    expect(isRefusal(text), text).toBe(true);
  }
  for (const text of ["auth-required: restricted to members", "error: bad filter", ""]) {
    expect(isRefusal(text), text).toBe(false);
  }
});
