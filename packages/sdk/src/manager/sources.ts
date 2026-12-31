/**
 * Relay sources beside the gateway's own relays, for a site that asks for them (`relaySources`).
 * Not in `@nostr-push/sdk/manager`: without the option every request stays as it is, and with it
 * only creates and changes the user makes anyway carry the sources.
 */
import { type GatewayMetadata, type RelaysInput, unsupportedSources } from "@nostr-push/protocol";
import type { Manager } from "./core.ts";
import type { NostrPushCoreOptions, RelaySources } from "./types.ts";

type Wanted = Pick<RelaysInput, "nip65_read" | "fallback" | "dm_relays">;

/** What the site asks for and `meta` offers. Turning a source off needs no offer. */
const wantedAt = (sources: RelaySources, meta: GatewayMetadata): Wanted => {
  const asked: Wanted = {
    ...(sources.nip65Read !== undefined ? { nip65_read: sources.nip65Read } : {}),
    ...(sources.fallback !== undefined ? { fallback: sources.fallback } : {}),
    ...(sources.dmRelays !== undefined ? { dm_relays: sources.dmRelays } : {}),
  };
  for (const s of unsupportedSources(asked, meta)) {
    delete asked[s as keyof Wanted];
  }
  // `watches_external` says nothing of messages: most gateways that have it read posts only.
  if (asked.dm_relays && !meta.preferences.categories.includes("dm")) {
    delete asked.dm_relays;
  }
  return asked;
};

/** Makes the creates and changes of `m` carry the sources the site asks for. */
const withSources = (m: Manager, sources: RelaySources | undefined): Manager => {
  if (!sources) {
    return m;
  }
  const plain = m.client.bind(m);
  m.client = (signer, gw, account) => {
    const client = plain(signer, gw, account);
    const wanted = wantedAt(sources, gw.meta);
    const names = Object.keys(wanted) as (keyof Wanted)[];
    if (names.length === 0) {
      return client;
    }
    const create = client.create.bind(client);
    const modify = client.modify.bind(client);
    client.create = (input, opts) =>
      create({ ...input, relays: { ...input.relays, ...wanted } }, opts);
    client.modify = (id, edit, ...rest) =>
      modify(
        id,
        (cur) => {
          const change = edit(cur);
          return names.every((k) => cur.relays[k] === wanted[k])
            ? change
            : { ...change, relays: { ...cur.relays, ...change?.relays, ...wanted } };
        },
        ...rest,
      );
    return client;
  };
  return m;
};

/** `m` with what `NostrPushCoreOptions` has beyond the options of `@nostr-push/sdk/manager`. */
export const withCoreOptions = (
  m: Manager,
  { relaySources, optIn, log }: Pick<NostrPushCoreOptions, "relaySources" | "optIn" | "log">,
): Manager => {
  const full = withSources(m, relaySources);
  optIn?.attach(full, log);
  return full;
};
