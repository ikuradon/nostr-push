/**
 * Routing records shared by the page (SDK) and the Service Worker (GUIDE §5 "Routing
 * records"): one record per subscription, keyed by (gateway api, sub, to) so the worker can
 * look up the receiving endpoint's gateway, `sub` and `to`.
 */
import type { PayloadType, Preferences } from "@nostr-push/protocol/light";

export interface RoutingRecord {
  /** Gateway `api` base URL. */
  gateway: string;
  /** Subscription id. */
  sub: string;
  /** Account pubkey (hex). */
  to: string;
  /** Bearer token for this subscription. */
  token: string;
  /** A retired subscription is never renewed; its token is used only to delete it. */
  retired: boolean;
  createdAt: number;
  expiresAt?: number;
  lastRenewAt?: number;
  /** Set when a background endpoint replacement failed and needs the foreground (NIP-98). */
  endpointNeedsUpdate?: boolean;
  /** Push endpoint last registered for this subscription (absent on records of 0.1.0). */
  endpoint?: string;
  /** VAPID key (unpadded base64url) the endpoint was subscribed with (absent on 0.1.0 records). */
  vapidPublicKey?: string;
  /**
   * Last known preferences of the subscription at the gateway (written by the SDK on create,
   * read and change; absent on older records). `reconcile` re-creates with them.
   */
  preferences?: Preferences;
}

/** The gateway selected for this origin's single push endpoint. */
export interface SelectedGateway {
  /** Gateway `api` base URL. */
  api: string;
  /** Gateway origin (identity). */
  origin: string;
  /** VAPID key the endpoint was subscribed with. */
  vapidPublicKey?: string;
}

/** An activation code that arrived before the create response (GUIDE §5). */
export interface PendingActivation {
  gateway: string;
  sub: string;
  to: string;
  code: string;
  receivedAt: number;
}

/** A create in flight: `create_id` persisted before sending (NIP "Re-create"). */
export interface PendingCreate {
  gateway: string;
  to: string;
  endpoint: string;
  createId: string;
  startedAt: number;
}

/**
 * A read-modify-write of one record. Return the new record, or `undefined` to leave it as it
 * is (for example when the token or the retired flag changed meanwhile).
 */
export type RecordUpdate = (current: RoutingRecord | undefined) => RoutingRecord | undefined;

/**
 * Result of `RecordStore.updateValue`: whether `fn`'s answer was written, and what is stored
 * under the key afterwards.
 */
export interface ValueUpdateResult<T> {
  written: boolean;
  value: T | undefined;
}

export interface RecordStore {
  getRecord(gateway: string, sub: string, to: string): Promise<RoutingRecord | undefined>;
  putRecord(record: RoutingRecord): Promise<void>;
  /** Atomic conditional update (one IndexedDB transaction). Returns the stored result. */
  updateRecord(
    gateway: string,
    sub: string,
    to: string,
    fn: RecordUpdate,
  ): Promise<RoutingRecord | undefined>;
  deleteRecord(gateway: string, sub: string, to: string): Promise<void>;
  listRecords(): Promise<RoutingRecord[]>;
  getValue<T>(key: string): Promise<T | undefined>;
  setValue<T>(key: string, value: T): Promise<void>;
  deleteValue(key: string): Promise<void>;
  listValues<T>(prefix: string): Promise<{ key: string; value: T }[]>;
  /**
   * Atomic read-modify-write of one value: no other writer can interleave. `fn` gets the
   * stored value and returns the new one, or `undefined` to write nothing. `fn` MUST be
   * synchronous (an IndexedDB transaction commits once control returns to the event loop);
   * if it throws, nothing is written and the call rejects with that error. Optional so that
   * existing custom stores stay valid; the shipped stores implement it.
   */
  updateValue?<T>(
    key: string,
    fn: (current: T | undefined) => T | undefined,
  ): Promise<ValueUpdateResult<T>>;
}

export const SELECTED_KEY = "selected";
export const activationKey = (gateway: string, sub: string, to: string): string =>
  `activation\n${gateway}\n${sub}\n${to}`;
export const pendingCreateKey = (gateway: string, to: string, endpoint: string): string =>
  `create\n${gateway}\n${to}\n${endpoint}`;

/** Data attached to every notification for tap routing. Never contains previews or tokens. */
export interface NotificationRouting {
  /** Gateway origin (identity), for the notification tag. */
  gateway: string | null;
  /** Gateway `api` of the matched routing record. */
  api?: string;
  /** Opaque id of the stored copy of this routing (cold taps). */
  tap?: string;
  sub: string | null;
  to: string | null;
  type: PayloadType;
  id?: string;
  kind?: number;
  category?: string;
  relay?: string;
}

/** Full routing of a shown notification, kept for cold taps (opaque id in the URL fragment). */
export const tapKey = (id: string): string => `tap\n${id}`;
/** Tap records older than this are pruned. */
export const TAP_TTL_SECONDS = 7 * 86400;

const recordKey = (gateway: string, sub: string, to: string): string => `${gateway}\n${sub}\n${to}`;

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** `updateValue`'s `fn` must be synchronous: a thenable would be stored as `{}`. */
const assertNotThenable = (next: unknown): void => {
  if (typeof (next as { then?: unknown } | null)?.then === "function") {
    throw new TypeError("updateValue: fn must return a value synchronously, not a promise");
  }
};

export class MemoryRecordStore implements RecordStore {
  readonly #records = new Map<string, RoutingRecord>();
  readonly #values = new Map<string, unknown>();

  async getRecord(gateway: string, sub: string, to: string): Promise<RoutingRecord | undefined> {
    return clone(this.#records.get(recordKey(gateway, sub, to)));
  }
  async putRecord(r: RoutingRecord): Promise<void> {
    this.#records.set(recordKey(r.gateway, r.sub, r.to), clone(r));
  }
  async updateRecord(
    gateway: string,
    sub: string,
    to: string,
    fn: RecordUpdate,
  ): Promise<RoutingRecord | undefined> {
    const key = recordKey(gateway, sub, to);
    const cur = clone(this.#records.get(key));
    const next = fn(cur);
    if (next === undefined) {
      return cur;
    }
    if (recordKey(next.gateway, next.sub, next.to) !== key) {
      throw new Error("updateRecord cannot change the record key");
    }
    this.#records.set(key, clone(next));
    return clone(next);
  }
  async deleteRecord(gateway: string, sub: string, to: string): Promise<void> {
    this.#records.delete(recordKey(gateway, sub, to));
  }
  async listRecords(): Promise<RoutingRecord[]> {
    return [...this.#records.values()].map(clone);
  }
  async getValue<T>(key: string): Promise<T | undefined> {
    return clone(this.#values.get(key) as T | undefined);
  }
  async setValue<T>(key: string, value: T): Promise<void> {
    this.#values.set(key, clone(value));
  }
  async deleteValue(key: string): Promise<void> {
    this.#values.delete(key);
  }
  async listValues<T>(prefix: string): Promise<{ key: string; value: T }[]> {
    return [...this.#values.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, value]) => ({ key, value: clone(value as T) }));
  }
  async updateValue<T>(
    key: string,
    fn: (current: T | undefined) => T | undefined,
  ): Promise<ValueUpdateResult<T>> {
    const cur = this.#values.get(key) as T | undefined;
    const next = fn(clone(cur));
    assertNotThenable(next);
    if (next === undefined) {
      return { written: false, value: clone(cur) };
    }
    this.#values.set(key, clone(next));
    return { written: true, value: clone(next) };
  }
}

export const DEFAULT_DB_NAME = "nostr-push";
const DB_VERSION = 1;
const RECORDS = "records";
const VALUES = "values";

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

/** IndexedDB store readable from both the page and the Service Worker. */
export class IndexedDbRecordStore implements RecordStore {
  readonly #name: string;
  readonly #factory: IDBFactory;
  #db: Promise<IDBDatabase> | undefined;

  constructor(opts: { name?: string; indexedDB?: IDBFactory } = {}) {
    this.#name = opts.name ?? DEFAULT_DB_NAME;
    const f = opts.indexedDB ?? globalThis.indexedDB;
    if (!f) {
      throw new Error("IndexedDB is not available");
    }
    this.#factory = f;
  }

  #open(): Promise<IDBDatabase> {
    this.#db ??= new Promise((resolve, reject) => {
      const r = this.#factory.open(this.#name, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains(RECORDS)) {
          db.createObjectStore(RECORDS);
        }
        if (!db.objectStoreNames.contains(VALUES)) {
          db.createObjectStore(VALUES);
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return this.#db;
  }

  async #run<T>(
    storeName: string,
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await this.#open();
    const tx = db.transaction(storeName, mode);
    const result = req(fn(tx.objectStore(storeName)));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return result;
  }

  async getRecord(gateway: string, sub: string, to: string): Promise<RoutingRecord | undefined> {
    return this.#run(RECORDS, "readonly", (s) => s.get(recordKey(gateway, sub, to))) as Promise<
      RoutingRecord | undefined
    >;
  }
  async putRecord(r: RoutingRecord): Promise<void> {
    await this.#run(RECORDS, "readwrite", (s) =>
      s.put(clone(r), recordKey(r.gateway, r.sub, r.to)),
    );
  }
  async updateRecord(
    gateway: string,
    sub: string,
    to: string,
    fn: RecordUpdate,
  ): Promise<RoutingRecord | undefined> {
    const key = recordKey(gateway, sub, to);
    const db = await this.#open();
    const tx = db.transaction(RECORDS, "readwrite");
    const store = tx.objectStore(RECORDS);
    let result: RoutingRecord | undefined;
    let failure: unknown;
    // get and put in one readwrite transaction: no other writer can interleave.
    const get = store.get(key);
    get.onsuccess = () => {
      const cur = get.result as RoutingRecord | undefined;
      try {
        const next = fn(cur === undefined ? undefined : clone(cur));
        if (next === undefined) {
          result = cur;
          return;
        }
        if (recordKey(next.gateway, next.sub, next.to) !== key) {
          throw new Error("updateRecord cannot change the record key");
        }
        store.put(clone(next), key);
        result = next;
      } catch (e) {
        failure = e;
        tx.abort();
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(failure ?? tx.error);
    });
    return result;
  }
  async deleteRecord(gateway: string, sub: string, to: string): Promise<void> {
    await this.#run(RECORDS, "readwrite", (s) => s.delete(recordKey(gateway, sub, to)));
  }
  async listRecords(): Promise<RoutingRecord[]> {
    return this.#run(RECORDS, "readonly", (s) => s.getAll()) as Promise<RoutingRecord[]>;
  }
  async getValue<T>(key: string): Promise<T | undefined> {
    return this.#run(VALUES, "readonly", (s) => s.get(key)) as Promise<T | undefined>;
  }
  async setValue<T>(key: string, value: T): Promise<void> {
    await this.#run(VALUES, "readwrite", (s) => s.put(clone(value), key));
  }
  async deleteValue(key: string): Promise<void> {
    await this.#run(VALUES, "readwrite", (s) => s.delete(key));
  }
  async updateValue<T>(
    key: string,
    fn: (current: T | undefined) => T | undefined,
  ): Promise<ValueUpdateResult<T>> {
    const db = await this.#open();
    const tx = db.transaction(VALUES, "readwrite");
    const store = tx.objectStore(VALUES);
    let result: ValueUpdateResult<T> = { written: false, value: undefined };
    let failure: unknown;
    // get and put in one readwrite transaction: no other writer can interleave.
    const get = store.get(key);
    get.onsuccess = () => {
      const cur = get.result as T | undefined;
      try {
        const next = fn(clone(cur));
        assertNotThenable(next);
        if (next === undefined) {
          result = { written: false, value: cur };
          return;
        }
        const stored = clone(next);
        store.put(stored, key);
        result = { written: true, value: stored };
      } catch (e) {
        failure = e;
        tx.abort();
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(failure ?? tx.error);
    });
    return result;
  }
  async listValues<T>(prefix: string): Promise<{ key: string; value: T }[]> {
    const db = await this.#open();
    const tx = db.transaction(VALUES, "readonly");
    const store = tx.objectStore(VALUES);
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const [keys, values] = await Promise.all([
      req(store.getAllKeys(range)),
      req(store.getAll(range)),
    ]);
    return keys.map((k, i) => ({ key: String(k), value: values[i] as T }));
  }

  close(): void {
    void this.#db?.then((db) => db.close());
    this.#db = undefined;
  }
}
