import type {
  Category,
  ErrorCode,
  FilterGroup,
  FromValue,
  Readiness,
  RelayState,
  SourceName,
  SubscriptionStatus,
} from "./constants.ts";
import type { NostrEvent } from "./event.ts";

/** `GET <origin>/.well-known/nostr-push.json`. Unknown fields must be ignored. */
export interface GatewayMetadata {
  version: string;
  name?: string;
  api: string;
  pubkey: string;
  vapid_public_key: string;
  retiring_vapid_keys?: { key: string; cutoff: number }[];
  watches_external: boolean;
  accepts_nip9a: boolean;
  attached_relays: string[];
  fallback_relays?: string[];
  push_origins?: PushOrigin[];
  access: "open" | "closed" | "paid";
  payment_url?: string | null;
  limits: GatewayLimits;
  preferences: AdvertisedPreferences;
  features: string[];
  contact?: string;
}

export interface PushOrigin {
  origin: string;
  proof?: boolean;
}

export interface GatewayLimits {
  max_subscriptions_per_pubkey?: number;
  max_expiry_seconds?: number;
  max_extra_relays?: number;
  max_payload_bytes?: number;
  max_mute_entries?: number;
  max_suppress_ids?: number;
  max_body_bytes?: number;
  /** Relays in `relays.nip9a`; advertised with `accepts_nip9a`. */
  max_nip9a_relays?: number;
  /** Relays read of each of a user's relay lists; advertised with `watches_external`. */
  max_read_relays?: number;
  /** People one subscription can name for `post`; advertised with that category. */
  max_authors?: number;
}

export interface AdvertisedPreferences {
  categories: string[];
  /** Offered too, but on only where a client names them. Missing: the gateway has none. */
  opt_in_categories?: string[];
  from: string[];
  mutes: string[];
  private_mutes: boolean;
}

export interface PushKeys {
  p256dh: string;
  auth: string;
}

export type FromSetting = FromValue | Partial<Record<Category, FromValue>>;

export interface Mutes {
  pubkeys?: string[];
  words?: string[];
  threads?: string[];
  hashtags?: string[];
}

/** Preferences as sent by a client (members may be omitted: defaults apply). */
export interface PreferencesInput {
  categories?: Category[];
  from?: FromSetting;
  mutes?: Mutes;
  public_mute_list?: boolean;
}

/** Preferences as stored with defaults filled in. */
export interface Preferences {
  categories: Category[];
  from: FromSetting;
  mutes: Mutes;
  public_mute_list: boolean;
}

export interface Nip9aRelay {
  url: string;
  d: string;
  refetch?: boolean;
}

export interface RelaysInput {
  attached?: boolean;
  nip65_read?: boolean;
  dm_relays?: boolean;
  extra?: string[];
  fallback?: boolean;
  nip9a?: Nip9aRelay[];
}

export interface Relays {
  attached: boolean;
  nip65_read: boolean;
  dm_relays: boolean;
  extra: string[];
  fallback: boolean;
  nip9a: Nip9aRelay[];
}

export interface BridgeProof {
  pubkey: string;
  expires_at: number;
  sig: string;
  /** Version 2 only: what the app hid the recipient's pubkey from the bridge with. */
  blind?: string;
}

/** `POST /subscriptions` body. */
export interface CreateBody {
  endpoint: string;
  keys: PushKeys;
  vapid_public_key: string;
  label?: string | null;
  expires_at?: number;
  create_id?: string;
  preferences?: PreferencesInput;
  private_mutes?: string;
  relays?: RelaysInput;
  lists?: NostrEvent[];
  bridge_proof?: BridgeProof;
}

/** `PATCH /subscriptions/<id>` body. */
export interface ChangeBody {
  generation: number;
  preferences?: PreferencesInput;
  private_mutes?: string | null;
  relays?: RelaysInput;
  lists?: NostrEvent[];
  label?: string | null;
}

export interface ListsBody {
  lists: NostrEvent[];
}

export interface RenewBody {
  expires_at?: number;
}

export interface ReplaceEndpointBody {
  endpoint: string;
  keys: PushKeys;
  vapid_public_key: string;
  bridge_proof?: BridgeProof;
}

export interface ReplaceEndpointResponse {
  status: SubscriptionStatus;
  expires_at: number;
}

export interface ActivateBody {
  code: string;
}

export interface SuppressBody {
  ids: string[];
}

/** `PUT /subscriptions/<id>/authors` body: whose new posts the category `post` is about. */
export interface AuthorsBody {
  authors: string[];
  /** Their answers too. */
  replies?: boolean;
  reposts?: boolean;
}

export interface StoredListRef {
  kind: number;
  id: string;
  created_at: number;
}

/** Body of `201`/`200` create, Read and Change. Create responses add `token`. */
export interface Settings {
  id: string;
  label: string | null;
  status: SubscriptionStatus;
  generation: number;
  create_id: string | null;
  expires_at: number;
  vapid_public_key: string;
  endpoint_origin: string;
  preferences: Preferences;
  relays: Relays;
  callbacks: Record<string, string>;
  unsupported: SourceName[];
  has_private_mutes: boolean;
  /** How many people it names for `post`, never who. Missing while that category is off. */
  author_count?: number;
  lists: StoredListRef[];
}

export interface CreateResponse extends Settings {
  token: string;
}

/** Entry of `GET /subscriptions`. */
export interface Entry {
  id: string;
  label: string | null;
  endpoint_origin: string;
  status: SubscriptionStatus;
  generation: number;
  expires_at: number;
  created_at: number;
  last_delivery_at: number | null;
}

export interface ListResponse {
  subscriptions: Entry[];
}

export interface RenewResponse {
  expires_at: number;
}

export interface TokenResponse {
  token: string;
}

export interface DiagnosticsRelay {
  url: string;
  sources: SourceName[];
  state: Partial<Record<FilterGroup | "post" | "callback", RelayState | string>>;
  message: string | null;
}

export interface Diagnostics {
  /** `post` only while that category is on. */
  readiness: Record<FilterGroup, Readiness> & { post?: Readiness };
  missing_lists: number[];
  gap: { from: number; until: number } | null;
  relays: DiagnosticsRelay[];
}

export interface ErrorBody {
  error: ErrorCode | string;
  message?: string;
  /** `409 generation`: the stored generation. */
  generation?: number;
  /** `409 endpoint_exists`: the other subscription id. */
  id?: string;
  /** `401 auth`: gateway clock. */
  time?: number;
}

/** Decrypted Web Push body (NIP-WP "Payload"). */
export interface PayloadBase {
  v: number;
  to: string;
  sub: string;
}

export interface EventPayload extends PayloadBase {
  id: string;
  relay?: string;
  kind: number;
  category: Category | string;
  created_at?: number;
  from?: string;
  preview?: string;
  amount?: number;
}

export interface WakePayload extends PayloadBase {
  wake: true;
  count?: number;
}

export interface ActivationPayload extends PayloadBase {
  activation: string;
}

export interface ExpiringPayload extends PayloadBase {
  expiring: number;
}

export interface TestPayload extends PayloadBase {
  category: "test";
}

export type Payload =
  | EventPayload
  | WakePayload
  | ActivationPayload
  | ExpiringPayload
  | TestPayload;

/** `<bridge origin>/.well-known/nostr-push-bridge.json`. */
export interface BridgeKeyDocument {
  pubkeys: string[];
}
