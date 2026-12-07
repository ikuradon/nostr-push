/**
 * What the contract suites return: cases as data, so an app runs them in its own test runner.
 * The few assertions they need are here (no assertion library).
 */

export interface ContractCase {
  readonly name: string;
  /** Resolves when the implementation behaves; rejects with what it did instead. */
  readonly run: () => Promise<void>;
}

/** A case's expectation did not hold. */
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractError";
  }
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new ContractError(message);
  }
}

/** JSON with sorted keys: equal values give equal text, whatever order a store keeps keys in. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  ) ?? "undefined";

export const equal = (actual: unknown, expected: unknown, message: string): void => {
  check(
    stable(actual) === stable(expected),
    `${message}: expected ${stable(expected)}, got ${stable(actual)}`,
  );
};

/** `p`, or a `ContractError` naming `what` once `ms` passed. */
export const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ContractError(`${what}: not within ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

export const until = async (condition: () => boolean, ms: number, what: string): Promise<void> => {
  const end = Date.now() + ms;
  while (!condition()) {
    check(Date.now() < end, `${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
