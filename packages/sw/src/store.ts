/**
 * Routing records shared by the page (SDK) and the Service Worker (GUIDE §5 "Routing
 * records"): one record per subscription, keyed by (gateway api, sub, to) so the worker can
 * look up the receiving endpoint's gateway, `sub` and `to`.
 */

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

export interface RecordStore {
  getRecord(gateway: string, sub: string, to: string): Promise<RoutingRecord | undefined>;
  putRecord(record: RoutingRecord): Promise<void>;
  deleteRecord(gateway: string, sub: string, to: string): Promise<void>;
  listRecords(): Promise<RoutingRecord[]>;
  getValue<T>(key: string): Promise<T | undefined>;
  setValue<T>(key: string, value: T): Promise<void>;
  deleteValue(key: string): Promise<void>;
  listValues<T>(prefix: string): Promise<{ key: string; value: T }[]>;
}

export const SELECTED_KEY = "selected";
export const activationKey = (gateway: string, sub: string, to: string): string =>
  `activation\n${gateway}\n${sub}\n${to}`;
export const pendingCreateKey = (gateway: string, to: string, endpoint: string): string =>
  `create\n${gateway}\n${to}\n${endpoint}`;

const recordKey = (gateway: string, sub: string, to: string): string => `${gateway}\n${sub}\n${to}`;

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export class MemoryRecordStore implements RecordStore {
  readonly #records = new Map<string, RoutingRecord>();
  readonly #values = new Map<string, unknown>();

  async getRecord(gateway: string, sub: string, to: string): Promise<RoutingRecord | undefined> {
    return clone(this.#records.get(recordKey(gateway, sub, to)));
  }
  async putRecord(r: RoutingRecord): Promise<void> {
    this.#records.set(recordKey(r.gateway, r.sub, r.to), clone(r));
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
