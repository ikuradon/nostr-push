/**
 * What an app behind a bridge meets, for its builder: pushes as Apple hands them over with the keys
 * that open them, the documents, answers and errors of a gateway and a bridge, and proofs. The
 * bridge's part is what the bridge says when it is asked; whatever is random there stands here as a
 * fixed value, so that the files change only when the protocol or the code does.
 */
import { createECDH, createHash } from "node:crypto";
import { Gateway, makeConfig as makeGatewayConfig } from "@nostr-push/gateway";
import {
  activationPayload,
  BRIDGE_WELL_KNOWN_PATH,
  type BridgeProof,
  type BridgeProofInput,
  base64urlEncode,
  blindedRecipient,
  type Diagnostics,
  type Entry,
  type ErrorBody,
  type ErrorCode,
  type EventPayload,
  expiringPayload,
  type ListResponse,
  type Payload,
  payloadType,
  type RenewResponse,
  type ReplaceEndpointResponse,
  type Settings,
  signBridgeProof,
  type TokenResponse,
  testPayload,
  utf8Encode,
  WELL_KNOWN_PATH,
  wakePayload,
} from "@nostr-push/protocol";
import {
  BLINDED_PROOF_VECTOR,
  BRIDGE_PROOF_NEGATIVES,
  BRIDGE_PROOF_VALID_AT,
  BRIDGE_PROOF_VECTOR,
  blindedProofVectorProof,
  bridgeProofVectorProof,
  sampleEntry,
  sampleSettings,
  TEST_PUBKEYS,
  TEST_SECRET_KEYS,
} from "@nostr-push/protocol/fixtures";
import {
  encryptAes128gcm,
  type P256KeyPair,
  paddedLength,
  type VapidKeys,
} from "@nostr-push/protocol/webpush";
import { DEFAULT_LIMITS } from "../../src/config.ts";
import { DEFAULT_ALERT, envelope } from "../../src/envelope.ts";
import { appleKey } from "./apple.ts";
import {
  APPLE,
  type Ctx,
  call,
  DEVICE_TOKEN,
  type Issued,
  lastChallenge,
  NOW,
  setup,
} from "./bridge.ts";

/** Where the files are; `pnpm fixtures` writes them anew. */
export const NATIVE_FIXTURES = new URL("../../../../fixtures/native/", import.meta.url);

/** Everything is about the phone, person, gateway and bridge of the proof vector in GUIDE §3. */
const V = BRIDGE_PROOF_VECTOR;
const GATEWAY = "https://push.example.com";
const OTHER_GATEWAY = "https://push.example.net";
const RELAY = "wss://relay.example.com/";
const [BRIDGE, HANDLE] = V.endpoint.split(/\/v1\/apns\/production\//) as [string, string];
const LEASE_UNTIL = NOW + 30 * 86400;

const digest = (name: string, bytes: number): Uint8Array =>
  new Uint8Array(createHash("sha256").update(name).digest().subarray(0, bytes));

/** The key pair of a small number: nobody can take it for a real one. */
const pair = (n: number): P256KeyPair => {
  const ecdh = createECDH("prime256v1");
  const privateKey = Buffer.alloc(32);
  privateKey[31] = n;
  ecdh.setPrivateKey(privateKey);
  return {
    privateKey: new Uint8Array(privateKey),
    publicKey: new Uint8Array(ecdh.getPublicKey()),
  };
};
const vapid = (n: number): VapidKeys => {
  const { publicKey, privateKey } = pair(n);
  return { publicKey: base64urlEncode(publicKey), privateKey: base64urlEncode(privateKey) };
};

/** A phone has a key pair, a secret and a subscription of its own at each gateway. */
const registration = (origin: string, gatewayKey: number, phoneKey: number) => ({
  origin,
  vapidPublicKey: vapid(gatewayKey).publicKey,
  phone: pair(phoneKey),
  auth: digest(`auth ${origin}`, 16),
  sub: base64urlEncode(digest(`subscription ${origin}`, 16)),
});
type Registration = ReturnType<typeof registration>;
const FIRST = registration(GATEWAY, 1, 2);
const SECOND = registration(OTHER_GATEWAY, 3, 4);
const SENT_WITH = pair(5);

const keys = () => ({
  recipient: V.recipient,
  device_token: DEVICE_TOKEN,
  gateways: [FIRST, SECOND].map((g) => ({
    origin: g.origin,
    vapid_public_key: g.vapidPublicKey,
    sub: g.sub,
    private_key: base64urlEncode(g.phone.privateKey),
    p256dh: base64urlEncode(g.phone.publicKey),
    auth: base64urlEncode(g.auth),
  })),
});

const { max_payload_bytes: BUDGET } = makeGatewayConfig({
  origin: GATEWAY,
  secretKey: TEST_SECRET_KEYS.gateway,
  vapid: { ...vapid(1), subject: "mailto:admin@example.com" },
  attachedRelays: [RELAY],
}).limits;

const push = async (name: string, payload: Payload, at: Registration = FIRST) => {
  const plain = utf8Encode(JSON.stringify(payload));
  const body = await encryptAes128gcm(plain, at.phone.publicKey, at.auth, {
    paddedLength: paddedLength(plain.length, BUDGET) as number,
    salt: digest(`salt ${name}`, 16),
    asKeyPair: SENT_WITH,
  });
  return {
    name,
    gateway: at.origin,
    type: payloadType(payload),
    payload,
    apns: JSON.parse(envelope(DEFAULT_ALERT, body)) as unknown,
  };
};

const pushes = () => {
  const [to, sub] = [V.recipient, FIRST.sub];
  const reply: EventPayload = {
    v: 1,
    to,
    sub,
    id: "d".repeat(64),
    relay: RELAY,
    kind: 1,
    category: "reply",
    created_at: NOW - 10,
  };
  const message: EventPayload = {
    v: 1,
    to,
    sub,
    id: "c".repeat(64),
    relay: RELAY,
    kind: 1059,
    category: "dm",
  };
  return Promise.all([
    push("activation", activationPayload(to, sub, "Zm9vYmFyYmF6")),
    push("expiring", expiringPayload(to, sub, LEASE_UNTIL)),
    push("wake with a number", wakePayload(to, sub, 4)),
    push("test", testPayload(to, sub)),
    push("reply with name and text", {
      ...reply,
      from: TEST_PUBKEYS.bob,
      preview: "Thanks, that fixed it!",
    }),
    push("reply without name and text", { ...reply, id: "b".repeat(64) }),
    push("message", message),
    push("test from another gateway", testPayload(to, SECOND.sub), SECOND),
    push("a version this app does not know", { ...reply, id: "a".repeat(64), v: 2 }),
  ]);
};

/** The gateway's own document, from a gateway that is made but never started. */
const gatewayDocument = async (): Promise<unknown> => {
  const gateway = new Gateway(
    makeGatewayConfig({
      origin: GATEWAY,
      name: "Example Push Gateway",
      contact: "mailto:admin@example.com",
      secretKey: TEST_SECRET_KEYS.gateway,
      vapid: { ...vapid(1), subject: "mailto:admin@example.com" },
      attachedRelays: [RELAY],
      pushOrigins: [{ origin: "https://*.push.apple.com" }, { origin: BRIDGE, proof: true }],
      acceptBridges: true,
      dm: true,
      acceptNip9a: true,
      dbPath: ":memory:",
    }),
  );
  try {
    return gateway.metadata();
  } finally {
    await gateway.stop();
  }
};

/** What a caller sees of an answer. */
interface Answer {
  when: string;
  request: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

const gatewayAnswers = (): Answer[] => {
  const settings: Settings = {
    ...sampleSettings,
    id: FIRST.sub,
    expires_at: LEASE_UNTIL,
    vapid_public_key: V.vapidPublicKey,
    endpoint_origin: BRIDGE,
  };
  const entry: Entry = {
    ...sampleEntry,
    id: FIRST.sub,
    endpoint_origin: BRIDGE,
    expires_at: LEASE_UNTIL,
  };
  const token = base64urlEncode(digest("token", 32));
  const diagnostics: Diagnostics = {
    readiness: { public: "ok", dm: "ok" },
    missing_lists: [],
    gap: null,
    relays: [
      {
        url: RELAY,
        sources: ["attached"],
        state: { public: "caught-up", dm: "quiet" },
        message: null,
      },
    ],
  };
  const at = `/v1/subscriptions/${FIRST.sub}`;
  const ok = (when: string, request: string, body: unknown, status = 200): Answer => ({
    when,
    request,
    status,
    body,
  });
  return [
    ok("registered", "POST /v1/subscriptions", { ...settings, token }, 201),
    ok(
      "registered, not activated yet",
      "POST /v1/subscriptions",
      {
        ...settings,
        status: "pending_activation",
        token,
      },
      201,
    ),
    ok("all of an account", "GET /v1/subscriptions", {
      subscriptions: [entry],
    } satisfies ListResponse),
    ok("its settings", `GET ${at}`, settings),
    ok("renewed", `POST ${at}/renew`, { expires_at: LEASE_UNTIL } satisfies RenewResponse),
    ok("another address, or gone and back", `PUT ${at}/endpoint`, {
      status: "active",
      expires_at: LEASE_UNTIL,
    } satisfies ReplaceEndpointResponse),
    ok("a new token", `POST ${at}/token`, { token } satisfies TokenResponse),
    ok("what is watched", `GET ${at}/relays`, diagnostics),
  ];
};

/** The NIP's table of errors; the type sees to it that none is left out. */
const GATEWAY_ERRORS: Record<
  ErrorCode,
  [status: number, more?: Partial<ErrorBody>, wait?: number]
> = {
  bad_request: [400],
  preference: [400],
  too_many: [400],
  vapid_key: [400],
  auth: [401, { time: NOW }],
  invalid_token: [401],
  origin_change_requires_nip98: [401],
  payment: [402],
  closed: [403],
  not_found: [404],
  generation: [409, { generation: 3 }],
  gone: [409],
  endpoint_exists: [409, { id: SECOND.sub }],
  too_large: [413],
  endpoint: [422],
  relay: [422],
  bridge_proof: [422],
  limit: [429],
  rate: [429, {}, 60],
  bridge_unavailable: [503, {}, 30],
};

const gatewayErrors = () => {
  const answer = (error: string, status: number, more?: Partial<ErrorBody>, wait?: number) => ({
    status,
    ...(wait === undefined ? {} : { headers: { "retry-after": String(wait) } }),
    body: { error, message: "for people: a client goes by the code", ...more },
  });
  return [
    ...Object.entries(GATEWAY_ERRORS).map(([code, rest]) => answer(code, ...rest)),
    // Codes the NIP does not have: a client goes by the status.
    answer("capacity", 503, {}, 3600),
    answer("internal", 500),
  ];
};

/** Asks a bridge everything an app asks, and for each way it can be refused. */
const bridgeAnswers = async (ctx: Ctx): Promise<{ answers: Answer[]; errors: Answer[] }> => {
  const answers: Answer[] = [];
  const errors: Answer[] = [];
  let phone: Pick<Issued, "handle" | "handle_secret"> = { handle: "", handle_secret: "" };
  const random = new Map<string, string>();

  /** With the values of GUIDE §3 in place of those the bridge drew. */
  const settled = (value: unknown): unknown => {
    let text = JSON.stringify(value);
    for (const [drawn, fixed] of random) {
      text = text.replaceAll(drawn, fixed);
    }
    return JSON.parse(text);
  };
  const ask = async (when: string, method: string, path: string, body?: unknown, secret = "") => {
    const headers = secret ? { authorization: `Bearer ${secret}` } : {};
    const r = await call(ctx, method, path, body, headers);
    const wait = r.headers.get("retry-after");
    if (r.status === 201) {
      const issued = r.body as Issued;
      phone = issued;
      random.set(issued.handle, HANDLE);
      random.set(issued.handle_secret, base64urlEncode(digest("handle secret", 32)));
    }
    const { bridge_proof: proof } = (r.body ?? {}) as Partial<Issued>;
    if (proof) {
      const { recipient, recipient_hash: hash } = body as Record<string, string>;
      const signed = hash
        ? { version: 2 as const, recipient: hash }
        : { recipient: recipient ?? "" };
      random.set(proof.sig, sign({ ...signed, expiresAt: proof.expires_at }).sig);
    }
    const answer = settled({
      when,
      request: `${method} ${path}`,
      status: r.status,
      ...(wait === null ? {} : { headers: { "retry-after": wait } }),
      ...(r.body === undefined ? {} : { body: r.body }),
    }) as Answer;
    (r.status < 400 ? answers : errors).push(answer);
  };

  const wish = {
    environment: "production",
    device_token: DEVICE_TOKEN,
    vapid_public_key: V.vapidPublicKey,
  };
  const about = { recipient_hash: BLINDED_PROOF_VECTOR.recipientHash, p256dh: V.p256dh };
  const register = (when: string, over: Partial<Record<keyof typeof wish, string>> = {}) =>
    ask(when, "POST", "/v1/handles", { ...wish, ...over });
  const own = (when: string, method: string, path: string, body?: unknown, secret?: string) =>
    ask(when, method, `/v1/handles/${phone.handle}${path}`, body, secret ?? phone.handle_secret);

  await register("asked for a handle: a code is on its way");
  await own("a proof before the code came back", "POST", "/proof", about);
  await own("a wrong code, or one that is over", "POST", "/verify", { code: "wrong" });
  const code = lastChallenge(ctx);
  await own("the code came back", "POST", "/verify", { code, ...about });
  await own("a proof for another account", "POST", "/proof", {
    ...about,
    recipient_hash: blindedRecipient(BLINDED_PROOF_VECTOR.blind, TEST_PUBKEYS.alice),
  });
  await own(
    "a proof that names the person, for a gateway without blinded_proof",
    "POST",
    "/proof",
    {
      recipient: V.recipient,
      p256dh: V.p256dh,
    },
  );
  await own("a proof without a person and a key", "POST", "/proof", {});
  await own("at each start: the same device token", "PUT", "/token", {
    device_token: DEVICE_TOKEN,
  });
  await own("a new device token: a code is on its way", "PUT", "/token", {
    device_token: "cd".repeat(32),
  });
  await own("a wrong secret, or a handle that is no more", "PUT", "/token", {}, "wrong");
  await own("given up", "DELETE", "");
  await own("a handle that was given up", "PUT", "/token", { device_token: DEVICE_TOKEN });

  await register("no device token", { device_token: "" });
  await register("no key of a gateway", { vapid_public_key: "" });
  await register("an environment there is not", { environment: "staging" });
  await register("an environment this bridge has no key for", { environment: "sandbox" });
  ctx.apns.answers.push(
    { status: 400, reason: "BadDeviceToken" },
    { status: 503, reason: "ServiceUnavailable" },
    { status: 403, reason: "InvalidProviderToken" },
  );
  await register("a device token Apple refuses, often of the other environment");
  await register("Apple is away");
  await register("Apple refuses the bridge: only its operator can mend it");
  await ask("no such address", "GET", "/v1/nothing");
  await ask("more than a request needs", "POST", "/v1/handles", {
    ...wish,
    more: "x".repeat(5000),
  });

  // Only the refusals at the end of these are news.
  const told = answers.length;
  for (let i = 0; i <= DEFAULT_LIMITS.handlesPerDevice; i++) {
    await register("");
    await own("the phone has as many handles as it may", "POST", "/verify", {
      code: lastChallenge(ctx),
    });
  }
  while (errors.at(-1)?.request !== "POST /v1/handles") {
    await register("too often in an hour");
  }
  return { answers: answers.slice(0, told), errors };
};

const vectorInput: BridgeProofInput = {
  endpoint: V.endpoint,
  vapidPublicKey: V.vapidPublicKey,
  recipient: V.recipient,
  p256dh: V.p256dh,
  expiresAt: V.expiresAt,
};
/** Without randomness, as the vectors in GUIDE §3. */
const sign = (over: Partial<BridgeProofInput>, key: Uint8Array = TEST_SECRET_KEYS.bridge) =>
  signBridgeProof({ ...vectorInput, ...over }, key, new Uint8Array(32));

/** Version 2: signed over a hash of the person, with the `blind` the app adds for the gateway. */
const blinded = (over: Partial<BridgeProofInput>): BridgeProof => {
  const { blind } = BLINDED_PROOF_VECTOR;
  const recipient = blindedRecipient(blind, over.recipient ?? V.recipient);
  return { ...sign({ ...over, version: 2, recipient }), blind };
};

const proofs = () => {
  const { expiresAt: _, ...request } = vectorInput;
  const now = BRIDGE_PROOF_VALID_AT;
  const cases = [
    { name: "as published in GUIDE §3", proof: bridgeProofVectorProof, request, now, valid: true },
    {
      name: "version 2, as published in GUIDE §3",
      proof: blindedProofVectorProof,
      request,
      now,
      valid: true,
    },
    ...BRIDGE_PROOF_NEGATIVES,
    {
      name: "made for another person",
      proof: sign({ recipient: TEST_PUBKEYS.alice }),
      request,
      now,
      valid: false,
    },
    {
      name: "made for another gateway",
      proof: sign({ vapidPublicKey: SECOND.vapidPublicKey }),
      request,
      now,
      valid: false,
    },
    {
      name: "version 2 made for another person",
      proof: blinded({ recipient: TEST_PUBKEYS.alice }),
      request,
      now,
      valid: false,
    },
    {
      name: "version 2 made for another gateway",
      proof: blinded({ vapidPublicKey: SECOND.vapidPublicKey }),
      request,
      now,
      valid: false,
    },
    {
      name: "signed with a key the bridge does not list",
      proof: sign({}, TEST_SECRET_KEYS.carol),
      request,
      now,
      valid: false,
    },
  ];
  return {
    pubkeys: [V.bridgePubkey],
    /** What the app makes of its own `blind` and pubkey, and gives the bridge. */
    blinded: {
      blind: BLINDED_PROOF_VECTOR.blind,
      recipient: V.recipient,
      recipient_hash: BLINDED_PROOF_VECTOR.recipientHash,
    },
    cases: cases.map(({ name, valid, now, proof, request: r }) => ({
      name,
      valid,
      now,
      request: {
        endpoint: r.endpoint,
        vapid_public_key: r.vapidPublicKey,
        recipient: r.recipient,
        p256dh: r.p256dh,
      },
      bridge_proof: proof,
    })),
  };
};

/** The files of `fixtures/native`, by name. */
export const nativeFixtures = async (): Promise<Record<string, string>> => {
  const ctx = await setup({
    apns: { ...APPLE, keys: { production: appleKey("PRODUCTION") } },
    previousPubkeys: [],
    limits: { ...DEFAULT_LIMITS, codesPerDeviceHour: 100 },
  });
  try {
    const bridgeDocument = (await call(ctx, "GET", BRIDGE_WELL_KNOWN_PATH)).body;
    const bridge = await bridgeAnswers(ctx);
    const [code] = ctx.apns.sent;
    const files = {
      "keys.json": keys(),
      "pushes.json": [
        {
          name: "code of the bridge",
          apns: {
            ...(JSON.parse(code?.payload ?? "{}") as object),
            np_challenge: base64urlEncode(digest("code", 16)),
          },
        },
        ...(await pushes()),
      ],
      "documents.json": {
        relay: {
          url: RELAY,
          body: {
            name: "relay.example.com",
            supported_nips: [1, 11, 42, 65, "9a"],
            push_gateway: GATEWAY,
          },
        },
        gateway: { url: `${GATEWAY}${WELL_KNOWN_PATH}`, body: await gatewayDocument() },
        bridge: { url: `${BRIDGE}${BRIDGE_WELL_KNOWN_PATH}`, body: bridgeDocument },
      },
      "answers.json": { gateway: gatewayAnswers(), bridge: bridge.answers },
      "errors.json": { gateway: gatewayErrors(), bridge: bridge.errors },
      "proofs.json": proofs(),
    };
    return Object.fromEntries(
      Object.entries(files).map(([name, content]) => [
        name,
        `${JSON.stringify(content, null, 2)}\n`,
      ]),
    );
  } finally {
    await ctx.close();
  }
};
