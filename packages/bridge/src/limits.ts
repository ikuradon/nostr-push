/** Limits for requests anybody may send. They are kept in memory: a restart begins anew. */
import { isIPv6 } from "node:net";

/** Keys remembered at once; the one that was idle longest goes first. */
const MAX_KEYS = 10000;

/** How often each key may do something within a stretch of time that moves along. */
export class Allowance {
  readonly #limit: number;
  readonly #seconds: number;
  readonly #taken = new Map<string, number[]>();

  constructor(limit: number, seconds: number) {
    this.#limit = limit;
    this.#seconds = seconds;
  }

  #recent(key: string, now: number): number[] {
    return (this.#taken.get(key) ?? []).filter((at) => at > now - this.#seconds);
  }

  /** Seconds until `key` may again; 0 if it may now. */
  wait(key: string, now: number): number {
    const recent = this.#recent(key, now);
    const oldest = recent[recent.length - this.#limit];
    return oldest === undefined ? 0 : oldest + this.#seconds - now;
  }

  take(key: string, now: number): void {
    const recent = [...this.#recent(key, now), now];
    // Insertion order doubles as the order of use.
    this.#taken.delete(key);
    this.#taken.set(key, recent);
    if (this.#taken.size > MAX_KEYS) {
      this.#taken.delete(this.#taken.keys().next().value as string);
    }
  }

  /** The last one did not happen after all. */
  giveBack(key: string): void {
    this.#taken.get(key)?.pop();
  }
}

/** What counts as one client: an IPv4 address, or the `/64` of an IPv6 address. */
export const clientKey = (address: string): string => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    return mapped[1] as string;
  }
  const [ip] = address.split("%") as [string];
  if (!isIPv6(ip)) {
    return address;
  }
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const left = groups(head);
  const right = groups(tail);
  // An embedded IPv4 address stands for two groups.
  const written = left.length + right.length + (ip.includes(".") ? 1 : 0);
  const all = [...left, ...Array<string>(8 - written).fill("0"), ...right];
  return `${all
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
};
