/** Wire version implemented by this package. */
export const WIRE_VERSION = "1";

export const WELL_KNOWN_PATH = "/.well-known/nostr-push.json";
export const BRIDGE_WELL_KNOWN_PATH = "/.well-known/nostr-push-bridge.json";

export const KIND = {
  metadata: 0,
  note: 1,
  contacts: 3,
  dm: 4,
  repost: 6,
  reaction: 7,
  genericRepost: 16,
  sealedGiftWrap: 1059,
  comment: 1111,
  zapReceipt: 9735,
  muteList: 10000,
  relayList: 10002,
  dmRelayList: 10050,
  httpAuth: 27235,
  clientAuth: 22242,
  longForm: 30023,
  nip9aSubscription: 30390,
} as const;

/**
 * The request to pay for a zap (NIP-57). It is never published: it stands in the receipt. Not in `KIND`,
 * which every client carries whole.
 */
export const ZAP_REQUEST = 9734;

export const CATEGORIES = ["dm", "reply", "mention", "repost", "reaction", "zap"] as const;
/** `quote` and `post` stand apart from the list: a gateway tells them only to whom asks for them by name. */
export type Category = (typeof CATEGORIES)[number] | "quote" | "post";

/**
 * Categories a gateway offers in `opt_in_categories` alone, so that only who names one gets it. In
 * `categories` it would turn itself on for every create that names none, and for clients in use.
 */
export const OPT_IN_CATEGORIES = ["zap", "quote", "post"] as const;
export type OptInCategory = (typeof OPT_IN_CATEGORIES)[number];

/** Payload-only category value (exempt from the advertised vocabulary). */
export const TEST_CATEGORY = "test";

/**
 * `followers` is reserved by the NIP. The legacy `none` (category off, dropped from NIP-WP) is
 * no value: see `LEGACY_FROM_OFF`.
 */
export const FROM_VALUES = ["all", "follows"] as const;
export type FromValue = (typeof FROM_VALUES)[number] | "followers";
/**
 * A sender filter value older clients send for "category off". Gateways accept it without
 * advertising it and store the category as left out of `categories` (GUIDE §1.3).
 */
export const LEGACY_FROM_OFF = "none";

export const MUTE_TYPES = ["pubkeys", "words", "threads", "hashtags"] as const;
export type MuteType = (typeof MUTE_TYPES)[number];

export const SOURCES = [
  "attached",
  "nip65_read",
  "dm_relays",
  "extra",
  "fallback",
  "nip9a",
] as const;
export type SourceName = (typeof SOURCES)[number];

export const FILTER_GROUPS = ["public", "dm"] as const;
export type FilterGroup = (typeof FILTER_GROUPS)[number];

/**
 * Kinds per category (NIP-WP "Preferences"). None for `post`: these are what a question about the user
 * asks for (`#p`), a `kind:30390` too, and a `post` does not name them (`posts.ts`).
 */
export const CATEGORY_KINDS: Record<Exclude<Category, "post">, readonly number[]> = {
  dm: [KIND.sealedGiftWrap, KIND.dm],
  reply: [KIND.note, KIND.comment],
  mention: [KIND.note, KIND.comment, KIND.longForm],
  quote: [KIND.note, KIND.comment, KIND.longForm],
  repost: [KIND.repost, KIND.genericRepost],
  reaction: [KIND.reaction],
  zap: [KIND.zapReceipt],
};

export const DM_KINDS: readonly number[] = CATEGORY_KINDS.dm;
export const PUBLIC_KINDS: readonly number[] = [
  KIND.note,
  KIND.comment,
  KIND.repost,
  KIND.genericRepost,
  KIND.reaction,
  KIND.zapReceipt,
  KIND.longForm,
];

export const groupOfCategory = (c: Category): FilterGroup => (c === "dm" ? "dm" : "public");

/** List kinds accepted in `lists` (kind 0 only for zaps). */
export const LIST_KINDS: readonly number[] = [
  KIND.contacts,
  KIND.muteList,
  KIND.relayList,
  KIND.dmRelayList,
  KIND.metadata,
];

export const SUBSCRIPTION_STATUSES = ["active", "pending_activation", "gone"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const RELAY_STATES = [
  "disconnected",
  "caught-up",
  "quiet",
  "unverified",
  "auth-required",
  "not-covered",
  "callback-pending",
  "callback-verified",
  "callback-degraded",
] as const;
export type RelayState = (typeof RELAY_STATES)[number];

export const READINESS_VALUES = ["ok", "degraded", "none", "off"] as const;
export type Readiness = (typeof READINESS_VALUES)[number];

export const ERROR_CODES = [
  "bad_request",
  "preference",
  "too_many",
  "vapid_key",
  "auth",
  "invalid_token",
  "origin_change_requires_nip98",
  "payment",
  "closed",
  "not_found",
  "generation",
  "gone",
  "endpoint_exists",
  "too_large",
  "endpoint",
  "relay",
  "bridge_proof",
  "limit",
  "rate",
  "bridge_unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** NIP-98 additions (NIP-WP "Registration API"). */
export const NIP98_MAX_SKEW_SECONDS = 300;
/** Minimum entropy of the NIP-98 `d` tag. */
export const NIP98_MIN_D_BITS = 64;

/** RECOMMENDED payload budget and minimum body limit. */
export const RECOMMENDED_MAX_PAYLOAD_BYTES = 2400;
export const MIN_MAX_BODY_BYTES = 524288;
export const PREVIEW_MAX_CODE_POINTS = 280;

/** CORS headers every response carries. */
export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Retry-After",
} as const;
export const CORS_ALLOW_HEADERS = "Authorization, Content-Type";
