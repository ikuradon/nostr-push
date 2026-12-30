import type { Server } from "node:http";
import { base64urlEncode, getPublicKey, randomBytes, utf8Encode } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import {
  encryptAes128gcm,
  generateP256KeyPair,
  generateVapidKeys,
  type P256KeyPair,
  type VapidKeys,
  vapidAuthorization,
} from "@nostr-push/protocol/webpush";
import type { ApnsRequest, ApnsResponse, ApnsSender } from "../../src/apns.ts";
import { Bridge } from "../../src/bridge.ts";
import { type BridgeConfig, makeConfig } from "../../src/config.ts";
import { createLogger } from "../../src/log.ts";
import { createBridgeServer, listen } from "../../src/server.ts";
import { HandleStore } from "../../src/store.ts";
import { appleKey } from "./apple.ts";

export const NOW = 1764720000;
export const DEVICE_TOKEN = "ab".repeat(32);
export const APPLE = { teamId: "TEAMID0000", topic: "com.example.app" };
export const KEY = appleKey("KEYID00000");

/** Fake APNs: records requests and answers from a queue (default 200). */
export class FakeApns implements ApnsSender {
  readonly sent: ApnsRequest[] = [];
  readonly answers: (ApnsResponse | Error | ((r: ApnsRequest) => ApnsResponse))[] = [];

  async send(r: ApnsRequest): Promise<ApnsResponse> {
    this.sent.push(r);
    const a = this.answers.shift() ?? { status: 200, apnsId: `id-${this.sent.length}` };
    if (a instanceof Error) {
      throw a;
    }
    return typeof a === "function" ? a(r) : a;
  }

  close(): void {}
}

export interface Device {
  ua: P256KeyPair;
  auth: Uint8Array;
  p256dh: string;
}

export const newDevice = async (): Promise<Device> => {
  const ua = await generateP256KeyPair();
  return { ua, auth: randomBytes(16), p256dh: base64urlEncode(ua.publicKey) };
};

export interface Ctx {
  bridge: Bridge;
  store: HandleStore;
  apns: FakeApns;
  server: Server;
  base: string;
  vapid: VapidKeys;
  logs: string[];
  config: BridgeConfig;
  now: { t: number };
  close(): Promise<void>;
}

export const setup = async (over: Partial<BridgeConfig> = {}, port = 0): Promise<Ctx> => {
  const now = { t: NOW };
  const config = makeConfig({
    secretKey: TEST_SECRET_KEYS.bridge,
    apns: { ...APPLE, keys: { production: KEY, sandbox: KEY } },
    previousPubkeys: [getPublicKey(TEST_SECRET_KEYS.carol)],
    ...over,
  });
  const store = new HandleStore(config.dbPath, now.t);
  const apns = new FakeApns();
  const logs: string[] = [];
  const log = createLogger("debug", "salt", (l) => logs.push(l));
  const bridge = new Bridge({ config, store, apns, log, now: () => now.t });
  const { maxBodyBytes, trustProxy } = config;
  const server = createBridgeServer(bridge, { maxBodyBytes, trustProxy, log });
  const bound = await listen(server, port, "127.0.0.1");
  return {
    bridge,
    store,
    apns,
    server,
    base: `http://127.0.0.1:${bound}`,
    vapid: await generateVapidKeys(),
    logs,
    config,
    now,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    },
  };
};

export const call = async (
  ctx: Pick<Ctx, "base">,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: unknown }> => {
  const res = await fetch(`${ctx.base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
};

export interface Issued {
  handle: string;
  handle_secret: string;
  endpoint: string;
  vapid_public_key: string;
  bridge_proof?: { pubkey: string; expires_at: number; sig: string } | undefined;
}

export const issue = async (ctx: Ctx, extra: Record<string, unknown> = {}): Promise<Issued> => {
  const r = await call(ctx, "POST", "/v1/handles", {
    environment: "production",
    device_token: DEVICE_TOKEN,
    vapid_public_key: ctx.vapid.publicKey,
    ...extra,
  });
  if (r.status !== 201) {
    throw new Error(`issue failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const issued = r.body as Issued;
  const { recipient, recipient_hash, p256dh } = extra;
  const v = await verify(ctx, issued, {
    ...(recipient !== undefined ? { recipient } : {}),
    ...(recipient_hash !== undefined ? { recipient_hash } : {}),
    ...(p256dh !== undefined ? { p256dh } : {}),
  });
  if (v.status !== 200) {
    throw new Error(`verify failed: ${v.status} ${JSON.stringify(v.body)}`);
  }
  // Tests count vendor calls from here on.
  ctx.apns.sent.length = 0;
  return { ...issued, ...(v.body as { bridge_proof?: Issued["bridge_proof"] }) };
};

/** The code of the latest challenge push (what the app reads from the background push). */
export const lastChallenge = (ctx: Ctx): string => {
  for (let i = ctx.apns.sent.length - 1; i >= 0; i--) {
    const r = ctx.apns.sent[i] as ApnsRequest;
    if (r.headers["apns-push-type"] === "background") {
      return (JSON.parse(r.payload) as { np_challenge: string }).np_challenge;
    }
  }
  throw new Error("no challenge sent");
};

export const verify = (
  ctx: Ctx,
  h: Pick<Issued, "handle" | "handle_secret">,
  extra: Record<string, unknown> = {},
  code = lastChallenge(ctx),
) =>
  call(
    ctx,
    "POST",
    `/v1/handles/${h.handle}/verify`,
    { code, ...extra },
    {
      authorization: `Bearer ${h.handle_secret}`,
    },
  );

/** A gateway-style RFC 8030 delivery to the bridge endpoint (rewritten to the test port). */
export const push = async (
  ctx: Pick<Ctx, "base"> & Partial<Pick<Ctx, "vapid" | "now">>,
  endpoint: string,
  opts: {
    device?: Device;
    plaintext?: string;
    body?: Uint8Array;
    ttl?: string | null;
    urgency?: string;
    vapid?: VapidKeys | null;
    authorization?: string;
    encoding?: string;
  } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> => {
  const device = opts.device ?? (await newDevice());
  const body =
    opts.body ??
    (await encryptAes128gcm(
      utf8Encode(opts.plaintext ?? '{"v":1}'),
      device.ua.publicKey,
      device.auth,
    ));
  const headers: Record<string, string> = { "content-encoding": opts.encoding ?? "aes128gcm" };
  if (opts.ttl !== null) {
    headers.ttl = opts.ttl ?? "3600";
  }
  if (opts.urgency) {
    headers.urgency = opts.urgency;
  }
  if (opts.authorization !== undefined) {
    headers.authorization = opts.authorization;
  } else if (opts.vapid !== null) {
    headers.authorization = await vapidAuthorization(
      endpoint,
      opts.vapid ?? (ctx.vapid as VapidKeys),
      "mailto:admin@example.com",
      ctx.now ? { now: ctx.now.t } : {},
    );
  }
  const url = new URL(endpoint);
  const res = await fetch(`${ctx.base}${url.pathname}`, {
    method: "POST",
    headers,
    body: Buffer.from(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
};

export const wpOf = (r: { payload: string }): Uint8Array => {
  const p = JSON.parse(r.payload) as { wp: string };
  return new Uint8Array(Buffer.from(p.wp, "base64"));
};
