/** What the lifecycle operations need from the manager (internal). */
import type { Nip07Signer } from "@nostr-push/protocol";
import type { RecordStore, RoutingRecord } from "@nostr-push/sw/store";
import type { NostrPushClient } from "../client.ts";
import type { FailOutcome } from "../outcome.ts";
import type { LoadedGateway } from "./settings.ts";
import type { AccountState, CommitMode, DeviceState, ManagerState } from "./state.ts";
import type {
  PlatformSeams,
  PublicCategory,
  PushManagerLike,
  SignerPresenceState,
  UpkeepOptions,
} from "./types.ts";

export interface Ctx {
  readonly platform: PlatformSeams;
  readonly defaultCategories: PublicCategory[] | undefined;
  readonly upkeepOptions: UpkeepOptions;
  /** Private mute lists given in this page, per account (`[["p", hex], …]` JSON; design 263). */
  readonly privateLists: Map<string, string>;
  store(): RecordStore;
  /** The active account now. */
  account(): string | null | undefined;
  /** Clock in milliseconds. */
  now(): number;
  lock<T>(fn: () => Promise<T>): Promise<T>;
  /** Reads (and bootstraps) the persisted state and the routing records; updates the view. */
  read(): Promise<ManagerState>;
  /** The last state read, without waiting (undefined before the first read). */
  cached(): ManagerState | undefined;
  records(): Promise<RoutingRecord[]>;
  /** The epoch CAS of design §5.2; `true` if written. */
  commit(
    pubkey: string,
    epoch: number,
    mode: CommitMode,
    patch: (a: AccountState) => AccountState,
    device?: (d: DeviceState) => DeviceState,
  ): Promise<boolean>;
  /** An unconditional atomic update (disable's intent, device fields). */
  update(fn: (s: ManagerState) => ManagerState | undefined): Promise<ManagerState>;
  /** The loaded gateway, if any. */
  gateway(): LoadedGateway | undefined;
  /**
   * Loads `origin` (metadata, version); it becomes the loaded gateway unless another one is
   * loaded. A failure is an outcome.
   */
  loadGateway(origin: string): Promise<LoadedGateway | FailOutcome>;
  /** The gateway `enable` uses when none is loaded: persisted or configured. */
  gatewayTarget(): string | undefined;
  /** The Service Worker's push manager (bounded wait for `ready`). */
  pushManager(): Promise<PushManagerLike>;
  /**
   * A client of `gw` (the gateway the operation started with) signing with `signer`. With
   * `account`, every request is refused (`SignerMismatchError`) unless it is still active.
   */
  client(signer: Nip07Signer, gw: LoadedGateway, account?: string): NostrPushClient;
  /** The app's signer bound to `account` and bounded by `signTimeoutMs`; undefined if none. */
  boundSigner(account: string): Nip07Signer | undefined;
  /**
   * `boundSigner` whose `getPublicKey` answers `account` without calling the signer (the
   * account was verified outside the lock); events are still checked.
   */
  opSigner(account: string): Nip07Signer | undefined;
  presence(account: string): SignerPresenceState;
  presenceSettled(): boolean;
  /**
   * Bound `getPublicKey` must answer `account` (may open login UI): checked once per gateway
   * `origin` (default: the loaded one) and presence. A failure is an outcome.
   */
  verifyAccount(account: string, origin?: string): Promise<FailOutcome | undefined>;
  /** Re-reads live facts (permission) into the snapshot. */
  touch(): void;
}
