/**
 * JSON Schemas (2020-12 subset, see validate.ts) for every NIP-WP body. Schemas check
 * shape only; semantic checks that need gateway metadata (advertised preferences, limits,
 * origins) live in preferences.ts and in the gateway. Unknown members are allowed
 * everywhere because the NIP tells receivers to ignore unknown fields.
 */
import type { JsonSchema } from "./validate.ts";

const S = "https://json-schema.org/draft/2020-12/schema";
const ID = "https://github.com/ikuradon/nostr-push/schemas/v1";

export const defs: Record<string, JsonSchema> = {
  hex32: { type: "string", pattern: "^[0-9a-f]{64}$" },
  hex64: { type: "string", pattern: "^[0-9a-f]{128}$" },
  /** base64url; trailing padding tolerated on input and canonicalised (GUIDE §3). */
  base64url: { type: "string", minLength: 1, pattern: "^[A-Za-z0-9_-]+={0,2}$" },
  /** At least 128 random bits, unpadded base64url. */
  id128: { type: "string", pattern: "^[A-Za-z0-9_-]{22,}$" },
  unixTime: { type: "integer", minimum: 0 },
  url: { type: "string", minLength: 1, maxLength: 4096 },
  event: {
    type: "object",
    required: ["id", "pubkey", "created_at", "kind", "tags", "content", "sig"],
    properties: {
      id: { $ref: "#/$defs/hex32" },
      pubkey: { $ref: "#/$defs/hex32" },
      created_at: { $ref: "#/$defs/unixTime" },
      kind: { type: "integer", minimum: 0, maximum: 65535 },
      tags: { type: "array", items: { type: "array", items: { type: "string" } } },
      content: { type: "string" },
      sig: { $ref: "#/$defs/hex64" },
    },
  },
  keys: {
    type: "object",
    required: ["p256dh", "auth"],
    properties: { p256dh: { $ref: "#/$defs/base64url" }, auth: { $ref: "#/$defs/base64url" } },
  },
  fromValue: { type: "string" },
  from: {
    anyOf: [
      { $ref: "#/$defs/fromValue" },
      { type: "object", additionalProperties: { $ref: "#/$defs/fromValue" } },
    ],
  },
  mutes: {
    type: "object",
    additionalProperties: { type: "array", items: { type: "string" } },
  },
  preferencesInput: {
    type: "object",
    properties: {
      categories: { type: "array", items: { type: "string" } },
      from: { $ref: "#/$defs/from" },
      mutes: { $ref: "#/$defs/mutes" },
      public_mute_list: { type: "boolean" },
    },
  },
  preferences: {
    type: "object",
    required: ["categories", "from", "mutes", "public_mute_list"],
    properties: {
      categories: { type: "array", items: { type: "string" } },
      from: { $ref: "#/$defs/from" },
      mutes: { $ref: "#/$defs/mutes" },
      public_mute_list: { type: "boolean" },
    },
  },
  nip9a: {
    type: "object",
    required: ["url", "d"],
    properties: {
      url: { $ref: "#/$defs/url" },
      d: { type: "string", minLength: 1 },
      refetch: { type: "boolean" },
    },
  },
  relaysInput: {
    type: "object",
    properties: {
      attached: { type: "boolean" },
      nip65_read: { type: "boolean" },
      dm_relays: { type: "boolean" },
      extra: { type: "array", items: { $ref: "#/$defs/url" } },
      fallback: { type: "boolean" },
      nip9a: { type: "array", items: { $ref: "#/$defs/nip9a" } },
    },
  },
  relays: {
    type: "object",
    required: ["attached", "nip65_read", "dm_relays", "extra", "fallback", "nip9a"],
    properties: {
      attached: { type: "boolean" },
      nip65_read: { type: "boolean" },
      dm_relays: { type: "boolean" },
      extra: { type: "array", items: { $ref: "#/$defs/url" } },
      fallback: { type: "boolean" },
      nip9a: { type: "array", items: { $ref: "#/$defs/nip9a" } },
    },
  },
  bridgeProof: {
    type: "object",
    required: ["pubkey", "expires_at", "sig"],
    properties: {
      pubkey: { type: "string" },
      expires_at: { $ref: "#/$defs/unixTime" },
      sig: { type: "string" },
      blind: { type: "string" },
    },
  },
  label: { type: ["string", "null"], maxLength: 256 },
  status: { enum: ["active", "pending_activation", "gone"] },
  entry: {
    type: "object",
    required: [
      "id",
      "label",
      "endpoint_origin",
      "status",
      "generation",
      "expires_at",
      "created_at",
      "last_delivery_at",
    ],
    properties: {
      id: { $ref: "#/$defs/id128" },
      label: { $ref: "#/$defs/label" },
      endpoint_origin: { type: "string" },
      status: { $ref: "#/$defs/status" },
      generation: { type: "integer", minimum: 1 },
      expires_at: { $ref: "#/$defs/unixTime" },
      created_at: { $ref: "#/$defs/unixTime" },
      last_delivery_at: { anyOf: [{ $ref: "#/$defs/unixTime" }, { type: "null" }] },
    },
  },
};

const withDefs = (name: string, schema: JsonSchema): JsonSchema => ({
  $schema: S,
  $id: `${ID}/${name}.json`,
  title: name,
  ...schema,
  $defs: defs,
});

export const createSchema = withDefs("create", {
  type: "object",
  required: ["endpoint", "keys", "vapid_public_key"],
  properties: {
    endpoint: { $ref: "#/$defs/url" },
    keys: { $ref: "#/$defs/keys" },
    vapid_public_key: { $ref: "#/$defs/base64url" },
    label: { $ref: "#/$defs/label" },
    expires_at: { $ref: "#/$defs/unixTime" },
    create_id: { $ref: "#/$defs/id128" },
    preferences: { $ref: "#/$defs/preferencesInput" },
    private_mutes: { type: "string" },
    relays: { $ref: "#/$defs/relaysInput" },
    lists: { type: "array", items: { $ref: "#/$defs/event" } },
    bridge_proof: { $ref: "#/$defs/bridgeProof" },
  },
});

export const changeSchema = withDefs("change", {
  type: "object",
  required: ["generation"],
  properties: {
    generation: { type: "integer", minimum: 1 },
    preferences: { $ref: "#/$defs/preferencesInput" },
    private_mutes: { type: ["string", "null"] },
    relays: { $ref: "#/$defs/relaysInput" },
    lists: { type: "array", items: { $ref: "#/$defs/event" } },
    label: { $ref: "#/$defs/label" },
  },
});

export const listsSchema = withDefs("lists", {
  type: "object",
  required: ["lists"],
  properties: { lists: { type: "array", items: { $ref: "#/$defs/event" } } },
});

export const renewSchema = withDefs("renew", {
  type: "object",
  properties: { expires_at: { $ref: "#/$defs/unixTime" } },
});

export const replaceEndpointSchema = withDefs("replace-endpoint", {
  type: "object",
  required: ["endpoint", "keys", "vapid_public_key"],
  properties: {
    endpoint: { $ref: "#/$defs/url" },
    keys: { $ref: "#/$defs/keys" },
    vapid_public_key: { $ref: "#/$defs/base64url" },
    bridge_proof: { $ref: "#/$defs/bridgeProof" },
  },
});

export const activateSchema = withDefs("activate", {
  type: "object",
  required: ["code"],
  properties: { code: { type: "string", minLength: 1, maxLength: 256 } },
});

export const suppressSchema = withDefs("suppress", {
  type: "object",
  required: ["ids"],
  properties: { ids: { type: "array", items: { $ref: "#/$defs/hex32" } } },
});

export const authorsSchema = withDefs("authors", {
  type: "object",
  required: ["authors"],
  properties: {
    authors: { type: "array", items: { $ref: "#/$defs/hex32" } },
    replies: { type: "boolean" },
    reposts: { type: "boolean" },
  },
});

export const settingsSchema = withDefs("settings", {
  type: "object",
  required: [
    "id",
    "label",
    "status",
    "generation",
    "create_id",
    "expires_at",
    "vapid_public_key",
    "endpoint_origin",
    "preferences",
    "relays",
    "callbacks",
    "unsupported",
    "has_private_mutes",
    "lists",
  ],
  properties: {
    id: { $ref: "#/$defs/id128" },
    label: { $ref: "#/$defs/label" },
    status: { $ref: "#/$defs/status" },
    generation: { type: "integer", minimum: 1 },
    create_id: { anyOf: [{ $ref: "#/$defs/id128" }, { type: "null" }] },
    expires_at: { $ref: "#/$defs/unixTime" },
    vapid_public_key: { $ref: "#/$defs/base64url" },
    endpoint_origin: { type: "string" },
    preferences: { $ref: "#/$defs/preferences" },
    relays: { $ref: "#/$defs/relays" },
    callbacks: { type: "object", additionalProperties: { type: "string" } },
    unsupported: { type: "array", items: { type: "string" } },
    has_private_mutes: { type: "boolean" },
    author_count: { type: "integer", minimum: 0 },
    lists: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "id", "created_at"],
        properties: {
          kind: { type: "integer" },
          id: { $ref: "#/$defs/hex32" },
          created_at: { $ref: "#/$defs/unixTime" },
        },
      },
    },
    token: { type: "string", minLength: 22 },
  },
});

export const entrySchema = withDefs("entry", { $ref: "#/$defs/entry" });

export const listResponseSchema = withDefs("list-response", {
  type: "object",
  required: ["subscriptions"],
  properties: { subscriptions: { type: "array", items: { $ref: "#/$defs/entry" } } },
});

const payloadBase = {
  v: { type: "integer" },
  to: { $ref: "#/$defs/hex32" },
  sub: { type: "string", minLength: 1 },
} satisfies Record<string, JsonSchema>;

/**
 * Decrypted push body. Only `v`, `to`, `sub` are required for every type; the type itself
 * is decided by `payloadType()` in the NIP's order, not by schema branching.
 */
export const payloadSchema = withDefs("payload", {
  type: "object",
  required: ["v", "to", "sub"],
  properties: {
    ...payloadBase,
    id: { $ref: "#/$defs/hex32" },
    relay: { type: "string" },
    kind: { type: "integer", minimum: 0 },
    category: { type: "string" },
    created_at: { $ref: "#/$defs/unixTime" },
    from: { $ref: "#/$defs/hex32" },
    preview: { type: "string", maxLength: 280 },
    amount: { type: "integer", minimum: 0 },
    wake: { type: "boolean" },
    count: { type: "integer", minimum: 1 },
    activation: { type: "string", minLength: 1 },
    expiring: { $ref: "#/$defs/unixTime" },
  },
});

const relayState = { type: "string" } satisfies JsonSchema;
const readiness = { enum: ["ok", "degraded", "none", "off"] } satisfies JsonSchema;

export const diagnosticsSchema = withDefs("diagnostics", {
  type: "object",
  required: ["readiness", "missing_lists", "gap", "relays"],
  properties: {
    readiness: {
      type: "object",
      required: ["public", "dm"],
      properties: { public: readiness, dm: readiness, post: readiness },
    },
    missing_lists: { type: "array", items: { type: "integer" } },
    gap: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          required: ["from", "until"],
          properties: { from: { $ref: "#/$defs/unixTime" }, until: { $ref: "#/$defs/unixTime" } },
        },
      ],
    },
    relays: {
      type: "array",
      items: {
        type: "object",
        required: ["url", "sources", "state", "message"],
        properties: {
          url: { type: "string" },
          sources: { type: "array", items: { type: "string" } },
          state: {
            type: "object",
            properties: {
              public: relayState,
              dm: relayState,
              post: relayState,
              callback: relayState,
            },
          },
          message: { type: ["string", "null"] },
        },
      },
    },
  },
});

export const metadataSchema = withDefs("metadata", {
  type: "object",
  required: [
    "version",
    "api",
    "pubkey",
    "vapid_public_key",
    "watches_external",
    "accepts_nip9a",
    "attached_relays",
    "access",
    "limits",
    "preferences",
    "features",
  ],
  properties: {
    version: { type: "string" },
    name: { type: "string" },
    api: { type: "string", pattern: "^https?://" },
    pubkey: { $ref: "#/$defs/hex32" },
    vapid_public_key: { $ref: "#/$defs/base64url" },
    retiring_vapid_keys: {
      type: "array",
      items: {
        type: "object",
        required: ["key", "cutoff"],
        properties: { key: { $ref: "#/$defs/base64url" }, cutoff: { $ref: "#/$defs/unixTime" } },
      },
    },
    watches_external: { type: "boolean" },
    accepts_nip9a: { type: "boolean" },
    attached_relays: { type: "array", items: { type: "string" } },
    fallback_relays: { type: "array", items: { type: "string" } },
    push_origins: {
      type: "array",
      items: {
        type: "object",
        required: ["origin"],
        properties: { origin: { type: "string" }, proof: { type: "boolean" } },
      },
    },
    access: { enum: ["open", "closed", "paid"] },
    payment_url: { type: ["string", "null"] },
    limits: {
      type: "object",
      additionalProperties: { type: "integer", minimum: 0 },
    },
    preferences: {
      type: "object",
      required: ["categories", "from", "mutes"],
      properties: {
        categories: { type: "array", items: { type: "string" } },
        opt_in_categories: { type: "array", items: { type: "string" } },
        from: { type: "array", items: { type: "string" } },
        mutes: { type: "array", items: { type: "string" } },
        private_mutes: { type: "boolean" },
      },
    },
    features: { type: "array", items: { type: "string" } },
    contact: { type: "string" },
  },
});

export const errorSchema = withDefs("error", {
  type: "object",
  required: ["error"],
  properties: {
    error: { type: "string" },
    message: { type: "string" },
    generation: { type: "integer" },
    id: { type: "string" },
    time: { type: "integer" },
  },
});

export const bridgeKeyDocumentSchema = withDefs("bridge-keys", {
  type: "object",
  required: ["pubkeys"],
  properties: { pubkeys: { type: "array", items: { $ref: "#/$defs/hex32" } } },
});

export const schemas = {
  create: createSchema,
  change: changeSchema,
  lists: listsSchema,
  renew: renewSchema,
  replaceEndpoint: replaceEndpointSchema,
  activate: activateSchema,
  suppress: suppressSchema,
  authors: authorsSchema,
  settings: settingsSchema,
  entry: entrySchema,
  listResponse: listResponseSchema,
  payload: payloadSchema,
  diagnostics: diagnosticsSchema,
  metadata: metadataSchema,
  error: errorSchema,
  bridgeKeyDocument: bridgeKeyDocumentSchema,
} as const;
