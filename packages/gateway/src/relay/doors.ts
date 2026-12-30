/**
 * Connections to outside relays by host and by network address (GUIDE §1.14). Whoever owns a domain
 * has as many names as they like, and all of them can lead to somebody else's server.
 */
import type { LookupAddress } from "node:dns";
import { clientKey } from "../http/server.ts";
import { type Accept, checkedLookup, type LookupFn } from "../net.ts";

export class Crowded extends Error {}

export class Doors {
  readonly #max: number;
  readonly #open = new Map<string, number>();

  constructor(max: number) {
    this.#max = max;
  }

  /** Counts a connection in, or throws `Crowded`. */
  enter(host: string): Entry {
    const taken: string[] = [];
    let left = false;
    const free = (key: string) => (this.#open.get(key) ?? 0) < this.#max;
    const take = (key: string) => {
      this.#open.set(key, (this.#open.get(key) ?? 0) + 1);
      taken.push(key);
    };
    // An address that stands in the URL is not looked up.
    const name = clientKey(host.replace(/^\[|\]$/g, "").replace(/\.$/, ""));
    if (!free(name)) {
      throw new Crowded();
    }
    take(name);
    return {
      lookup: (allowPrivate) => {
        // By network, as clients are counted: one line has any number of IPv6 addresses.
        const accept: Accept = (address) => free(clientKey(address));
        const lookup = checkedLookup(allowPrivate, accept);
        return (hostname, options, cb) =>
          lookup(hostname, options, (err, address, family) => {
            const first = typeof address === "string" ? address : address[0]?.address;
            if (!err && first !== undefined && !left) {
              take(clientKey(first));
            }
            cb(err, address as LookupAddress[], family);
          });
      },
      leave: () => {
        left = true;
        for (const key of taken.splice(0)) {
          const n = (this.#open.get(key) ?? 0) - 1;
          if (n > 0) {
            this.#open.set(key, n);
          } else {
            this.#open.delete(key);
          }
        }
      },
    };
  }
}

/** One connection's place, until it leaves. */
export interface Entry {
  /** A `lookup` for its socket that also counts the address the name leads to. */
  lookup(allowPrivate: boolean): LookupFn;
  leave(): void;
}
