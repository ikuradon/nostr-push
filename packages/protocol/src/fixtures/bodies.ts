/** Sample wire bodies taken from the NIP's examples, with concrete test values. */
import { finalizeEvent, type NostrEvent } from "../event.ts";
import type {
  CreateBody,
  Diagnostics,
  Entry,
  GatewayMetadata,
  Payload,
  Settings,
} from "../types.ts";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "./keys.ts";
import { RFC8291_VECTOR } from "./webpush.ts";

export const sampleMetadata: GatewayMetadata = {
  version: "1",
  name: "Example Push Gateway",
  api: "https://push.example.com/v1",
  pubkey: TEST_PUBKEYS.gateway,
  vapid_public_key: RFC8291_VECTOR.asPublic,
  retiring_vapid_keys: [],
  watches_external: false,
  accepts_nip9a: false,
  attached_relays: ["wss://relay.example.com/"],
  fallback_relays: [],
  push_origins: [
    { origin: "https://*.push.apple.com" },
    { origin: "https://bridge.example.org", proof: true },
  ],
  access: "open",
  payment_url: null,
  limits: {
    max_subscriptions_per_pubkey: 10,
    max_expiry_seconds: 2592000,
    max_extra_relays: 5,
    max_payload_bytes: 2400,
    max_mute_entries: 2000,
    max_suppress_ids: 50,
    max_body_bytes: 524288,
  },
  preferences: {
    categories: ["dm", "reply", "mention", "repost", "reaction"],
    from: ["all", "follows", "none"],
    mutes: ["pubkeys"],
    private_mutes: false,
  },
  features: [],
  contact: "mailto:admin@example.com",
};

/** A signed kind:3 by `alice` following `bob`. */
export const sampleContactList = (createdAt = 1764719000): NostrEvent =>
  finalizeEvent(
    { kind: 3, created_at: createdAt, tags: [["p", TEST_PUBKEYS.bob]], content: "" },
    TEST_SECRET_KEYS.alice,
  );

export const sampleCreateBody = (overrides: Partial<CreateBody> = {}): CreateBody => ({
  endpoint: "https://web.push.apple.com/send/abc123",
  keys: { p256dh: RFC8291_VECTOR.uaPublic, auth: RFC8291_VECTOR.authSecret },
  vapid_public_key: RFC8291_VECTOR.asPublic,
  label: "Phone",
  create_id: "AAAAAAAAAAAAAAAAAAAAAA",
  preferences: {
    categories: ["dm", "reply", "mention"],
    from: { reaction: "follows" },
    mutes: { pubkeys: [TEST_PUBKEYS.carol] },
    public_mute_list: true,
  },
  relays: { attached: true },
  lists: [sampleContactList()],
  ...overrides,
});

export const sampleSettings: Settings = {
  id: "c3Vic2NyaXB0aW9uLWlkLTE",
  label: "Phone",
  status: "active",
  generation: 1,
  create_id: "AAAAAAAAAAAAAAAAAAAAAA",
  expires_at: 1767225600,
  vapid_public_key: RFC8291_VECTOR.asPublic,
  endpoint_origin: "https://web.push.apple.com",
  preferences: {
    categories: ["dm", "reply", "mention"],
    from: { reaction: "follows" },
    mutes: { pubkeys: [TEST_PUBKEYS.carol] },
    public_mute_list: true,
  },
  relays: {
    attached: true,
    nip65_read: false,
    dm_relays: false,
    extra: [],
    fallback: false,
    nip9a: [],
  },
  callbacks: {},
  unsupported: [],
  has_private_mutes: false,
  lists: [{ kind: 3, id: "f".repeat(64), created_at: 1764719000 }],
};

export const sampleEntry: Entry = {
  id: sampleSettings.id,
  label: "Phone",
  endpoint_origin: "https://web.push.apple.com",
  status: "active",
  generation: 1,
  expires_at: 1767225600,
  created_at: 1764719000,
  last_delivery_at: null,
};

const to = TEST_PUBKEYS.alice;
const sub = sampleSettings.id;

export const samplePayloads: Record<string, Payload> = {
  event: {
    v: 1,
    to,
    sub,
    id: "d".repeat(64),
    relay: "wss://relay.example.com/",
    kind: 1,
    category: "reply",
    created_at: 1764719990,
    from: TEST_PUBKEYS.bob,
    preview: "Thanks, that fixed it!",
  },
  dm: {
    v: 1,
    to,
    sub,
    id: "c".repeat(64),
    relay: "wss://relay.example.com/",
    kind: 1059,
    category: "dm",
  },
  wake: { v: 1, to, sub, wake: true, count: 4 },
  activation: { v: 1, to, sub, activation: "Zm9vYmFyYmF6" },
  expiring: { v: 1, to, sub, expiring: 1767225600 },
  test: { v: 1, to, sub, category: "test" },
};

export const sampleDiagnostics: Diagnostics = {
  readiness: { public: "ok", dm: "degraded" },
  missing_lists: [10050],
  gap: { from: 1764600000, until: 1764603600 },
  relays: [
    {
      url: "wss://relay.example.com/",
      sources: ["attached"],
      state: { public: "caught-up", dm: "quiet" },
      message: null,
    },
    {
      url: "wss://relay.example.net/",
      sources: ["nip9a"],
      state: { callback: "callback-verified" },
      message: null,
    },
    {
      url: "wss://dm.example.org/",
      sources: ["dm_relays"],
      state: { dm: "auth-required" },
      message: "auth-required: sign in",
    },
  ],
};
