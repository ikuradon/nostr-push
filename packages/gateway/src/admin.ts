/**
 * Operator CLI on the gateway database (no HTTP surface): list, count and delete
 * subscriptions, and purge stored private mutes and lists of authors. Safe while the gateway runs (SQLite WAL, busy
 * timeout): the gateway takes a deleted subscription off the relays at its next maintenance run
 * (every 60 s). Output never carries endpoints, keys, tokens, private mutes or authors.
 */
import { existsSync } from "node:fs";
import { endpointOrigin } from "@nostr-push/protocol";
import { DEFAULT_DB_PATH } from "./config.ts";
import { Store, type SubscriptionRow } from "./db.ts";

export const ADMIN_USAGE = `usage: nostr-push-admin [--db <path>] <command>
  stats                       subscriptions per status and distinct pubkeys
  list [--pubkey <hex>]       one JSON line per subscription
  delete <id>...              delete subscriptions by id
  delete --pubkey <hex>       delete every subscription of a pubkey
  clear-private-mutes         delete every stored private-mutes payload (prints the count)
  clear-authors               delete whom subscriptions named for posts (prints how many had a list)
For a gateway with MODE=personal, with its settings in the environment:
  status                      its signer, its devices and its relays
  setup-code                  a new code for its setup page
  pair <bunker://...>         pair a remote signer by the signer's address
  pair --relay <wss://...>    pair one by an address of the gateway, at a relay the signer uses
  unpair                      end the pairing: it signs in nowhere any more
The database is --db, else DB_PATH, else ./nostr-push.sqlite (as the gateway).
A deleted subscription is gone for good, but a client may register again (the SDK re-creates a
missing subscription on a repair in the foreground). Use ACCESS=closed to keep someone out.
Cleared private mutes are sent again by SDK clients that saw the feature off or the gateway key
change; others only after a signed read of their settings. Clear authors after a restart with POSTS=0: a
gateway that offers posts asks its relays for the same people until its next start.`;

export interface AdminIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
}

/** What the operator can delete of all subscriptions at once. */
const CLEARS: Record<string, (store: Store) => number> = {
  "clear-private-mutes": (store) => store.clearPrivateMutes(),
  "clear-authors": (store) => store.clearAuthors(),
};

const HEX64 = /^[0-9a-f]{64}$/;

const entry = (s: SubscriptionRow) => ({
  id: s.id,
  pubkey: s.pubkey,
  status: s.status,
  endpoint_origin: endpointOrigin(s.endpoint),
  label: s.label,
  created_at: s.created_at,
  expires_at: s.expires_at,
  last_delivery_at: s.last_delivery_at,
});

/** Runs one admin command; returns the exit code (0 ok, 1 not found, 2 usage, setup or database). */
export const runAdmin = (argv: readonly string[], io: AdminIo): number => {
  const args = [...argv];
  let db = io.env.DB_PATH ?? DEFAULT_DB_PATH;
  const dbAt = args.indexOf("--db");
  if (dbAt >= 0) {
    const v = args[dbAt + 1];
    if (!v) {
      io.err(ADMIN_USAGE);
      return 2;
    }
    db = v;
    args.splice(dbAt, 2);
  }
  const [command, ...rest] = args;
  const pubkeyArg = (): string | undefined | false => {
    const at = rest.indexOf("--pubkey");
    if (at < 0) {
      return undefined;
    }
    const v = rest[at + 1]?.toLowerCase();
    rest.splice(at, 2);
    return v !== undefined && HEX64.test(v) ? v : false;
  };
  if (
    command === undefined ||
    !["stats", "list", "delete", ...Object.keys(CLEARS)].includes(command)
  ) {
    io.err(ADMIN_USAGE);
    return 2;
  }
  const pubkey = pubkeyArg();
  if (pubkey === false) {
    io.err("--pubkey takes a 64-character hex pubkey");
    return 2;
  }
  if (
    ((command === "stats" || command in CLEARS) && (pubkey !== undefined || rest.length > 0)) ||
    (command === "list" && rest.length > 0) ||
    (command === "delete" && (pubkey === undefined) === (rest.length === 0))
  ) {
    io.err(ADMIN_USAGE);
    return 2;
  }
  // Opening a missing path would create an empty database and report nothing.
  if (db !== ":memory:" && !existsSync(db)) {
    io.err(`no database at ${db}`);
    return 2;
  }
  let store: Store;
  try {
    store = new Store(db);
  } catch (e) {
    io.err(`cannot open ${db}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  try {
    if (command === "stats") {
      io.out(JSON.stringify({ ...store.totals(), by_status: store.countByStatus() }));
      return 0;
    }
    if (CLEARS[command]) {
      const cleared = CLEARS[command](store);
      store.emptyLog();
      io.out(JSON.stringify({ cleared }));
      return 0;
    }
    if (command === "list") {
      const subs = pubkey !== undefined ? store.listByPubkey(pubkey) : store.listSubscriptions();
      for (const s of subs) {
        io.out(JSON.stringify(entry(s)));
      }
      return 0;
    }
    const targets =
      pubkey !== undefined
        ? store.listByPubkey(pubkey)
        : rest.map((id) => store.getSubscription(id) ?? id);
    let missing = 0;
    for (const t of targets) {
      if (typeof t === "string") {
        io.err(`not found: ${t}`);
        missing++;
        continue;
      }
      store.deleteSubscription(t.id);
      io.out(JSON.stringify({ deleted: t.id, pubkey: t.pubkey }));
    }
    if (pubkey !== undefined && targets.length === 0) {
      io.err("no subscriptions for that pubkey");
      return 1;
    }
    return missing > 0 ? 1 : 0;
  } catch (e) {
    io.err(`database error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  } finally {
    store.close();
  }
};
