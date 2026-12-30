/**
 * What the device keeps of an account's registrations, under a key of its own: a copy of the SDK
 * that does not know NIP-9A writes the manager's state without the fields it does not know.
 * Holds the secret addresses; nothing of it leaves the store but through `view.ts`.
 */
import type { NostrEvent } from "@nostr-push/protocol";
import type { RecordStore } from "@nostr-push/sw/store";
import type { Nip9aProblem } from "./types.ts";

const PREFIX = "nip9a\n";
export const recordKey = (pubkey: string): string => `${PREFIX}${pubkey}`;

export interface Registration {
  /** Normalised relay URL. */
  url: string;
  d: string;
  callback: string;
  /** The latest revision, kept from the signature on: it goes out again without a new one. */
  event?: NostrEvent;
  /** The revision the relay took last, and when (ms). */
  taken?: { id: string; kinds: number[]; at: number };
  /** When a revision was sent last (ms); written before sending, so that one tab does it. */
  triedAt?: number;
  problem?: { type: Nip9aProblem; message: string | null };
  /** What the diagnostics said last of the address. */
  callbackState?: "pending" | "on" | "degraded";
  /** The gateway's words for `degraded`. */
  gatewayMessage?: string | null;
  /** The gateway gave out another address: this one is dead, and its `d` with it. */
  lost?: boolean;
}

/** The addresses of one subscription. */
export interface Connected {
  api: string;
  sub: string;
  relays: Registration[];
}

/** The last look at the user's relays. */
export interface Look {
  /** ms. */
  at: number;
  /** Read relays that say `"9a"`. */
  yes: string[];
  /** Asked, and do not. */
  no: string[];
  /** Nobody answered: look again soon. */
  unsure?: boolean;
}

export interface Nip9aRecord {
  look?: Look;
  /** Present: the user wants the relays to call. */
  on?: Connected;
}

const normalize = (v: unknown): Nip9aRecord => {
  const { look, on } = (typeof v === "object" && v !== null ? v : {}) as Nip9aRecord;
  return {
    ...(Array.isArray(look?.yes) && Array.isArray(look.no) ? { look } : {}),
    ...(Array.isArray(on?.relays) ? { on } : {}),
  };
};

export const readRecord = async (store: RecordStore, pubkey: string): Promise<Nip9aRecord> =>
  normalize(await store.getValue(recordKey(pubkey)));

/** One transaction; `fn` returns `undefined` to change nothing. */
export const editRecord = async (
  store: RecordStore,
  pubkey: string,
  fn: (cur: Nip9aRecord) => Nip9aRecord | undefined,
): Promise<{ written: boolean; record: Nip9aRecord }> => {
  const res = await (store as Required<RecordStore>).updateValue<Nip9aRecord>(
    recordKey(pubkey),
    (cur) => fn(normalize(cur)),
  );
  return { written: res.written, record: normalize(res.value) };
};

/** The accounts with a record. */
export const recordedAccounts = async (store: RecordStore): Promise<string[]> =>
  (await store.listValues(PREFIX)).map(({ key }) => key.slice(PREFIX.length));

/** The registrations of the subscription `sub` at `api`; those of an earlier one are dead. */
export const registrationsAt = (
  record: Nip9aRecord,
  at: { api: string; sub: string },
): Registration[] =>
  record.on?.api === at.api && record.on.sub === at.sub ? record.on.relays : [];

/** An edit of one registration, if it is still the one with this address. */
export const editRegistration =
  (
    was: Pick<Registration, "url" | "callback" | "d">,
    fn: (reg: Registration) => Registration | undefined,
  ) =>
  (cur: Nip9aRecord): Nip9aRecord | undefined => {
    const reg = cur.on?.relays.find(
      (r) => r.url === was.url && r.d === was.d && r.callback === was.callback,
    );
    const next = reg && fn(reg);
    return cur.on && next
      ? { ...cur, on: { ...cur.on, relays: cur.on.relays.map((r) => (r === reg ? next : r)) } }
      : undefined;
  };
