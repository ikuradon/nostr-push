/** Test harness: relay + push service + gateway + NIP-98 client helpers. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  finalizeEvent,
  getPublicKey,
  type NostrEvent,
  type Settings,
  signNip98,
  unixNow,
} from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { type ConfigInput, makeConfig } from "../../src/config.ts";
import { Gateway, type GatewayOptions } from "../../src/gateway.ts";
import { createLogger } from "../../src/log.ts";
import { functionPolicy } from "../../src/read-policy.ts";
import type { Device } from "./push-service.ts";
import { PushService } from "./push-service.ts";
import { relayPolicy, TestRelay } from "./relay.ts";

export const waitFor = async <T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 8000,
  label = "condition",
): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) {
      return v;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The metrics token the harness sets with private mutes (test value). */
export const TEST_METRICS_TOKEN = "test-metrics-token-not-secret";

export interface Harness {
  relay: TestRelay;
  push: PushService;
  gateway: Gateway;
  dir: string;
  dbPath: string;
  logs: string[];
  vapid: { publicKey: string; privateKey: string };
  start(over?: ConfigInput, opts?: GatewayOptions): Promise<Gateway>;
  restart(over?: ConfigInput, opts?: GatewayOptions): Promise<Gateway>;
  close(): Promise<void>;
  api(path: string): string;
  /** Signed request (NIP-98) as `sk`. */
  nip98(
    sk: Uint8Array,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> | undefined; headers: Headers }>;
  bearer(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> | undefined; headers: Headers }>;
  subscribe(
    sk: Uint8Array,
    device: Device,
    extra?: Record<string, unknown>,
  ): Promise<Settings & { token: string }>;
  /** Waits until every attached relay is subscribed and caught up. */
  ready(): Promise<void>;
}

const call = async (
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
) => {
  const res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    headers: res.headers,
  };
};

export const createHarness = async (): Promise<Harness> => {
  const relay = new TestRelay();
  await relay.start();
  const push = new PushService();
  await push.start();
  const base = process.env.TMPDIR ?? tmpdir();
  const dir = mkdtempSync(join(base, "nostr-push-gw-"));
  const dbPath = join(dir, "gateway.sqlite");
  const vapid = await generateVapidKeys();
  const logs: string[] = [];
  relay.privilegedReaders.add(getPublicKey(TEST_SECRET_KEYS.gateway));

  const h: Harness = {
    relay,
    push,
    dir,
    dbPath,
    logs,
    vapid,
    gateway: undefined as unknown as Gateway,
    async start(over = {}, opts = {}) {
      const config = makeConfig({
        origin: "https://push.example.com",
        listenHost: "127.0.0.1",
        port: 0,
        secretKey: TEST_SECRET_KEYS.gateway,
        vapid: { ...vapid, subject: "mailto:admin@example.com" },
        attachedRelays: [relay.url],
        pushOrigins: [{ origin: push.origin }],
        dbPath,
        allowInsecureEndpoints: true,
        allowPrivateRelays: true,
        logLevel: "debug",
        // The harness injects a read policy (`opts.policy`) instead of `MAY_READ`.
        dm: true,
        // Private mutes need a metrics token.
        ...(over.privateMutes ? { metricsToken: TEST_METRICS_TOKEN } : {}),
        ...over,
        timing: {
          burstLimit: 100,
          probeIntervalSeconds: 1,
          maintenanceIntervalSeconds: 3600,
          senderPollMs: 20,
          ...over.timing,
        },
        reqPlanning: {
          // Synchronous REQ sends as before batching; batching tests set a window, and the
          // whole suite can run with one (TEST_REQ_BATCH_WINDOW_MS).
          batchWindowMs: Number(process.env.TEST_REQ_BATCH_WINDOW_MS ?? 0),
          ...over.reqPlanning,
        },
      });
      const gw = new Gateway(config, {
        logger: createLogger({ level: "debug", sink: (l) => logs.push(l) }),
        policy: functionPolicy(relayPolicy),
        ...opts,
      });
      await gw.start();
      h.gateway = gw;
      return gw;
    },
    async restart(over, opts) {
      await h.gateway.stop();
      return h.start(over, opts);
    },
    async close() {
      await h.gateway?.stop().catch(() => {});
      await relay.stop();
      await push.stop();
      rmSync(dir, { recursive: true, force: true });
    },
    api(path) {
      return `http://127.0.0.1:${h.gateway.port}/v1${path}`;
    },
    async nip98(sk, method, path, body) {
      const text = body === undefined ? undefined : JSON.stringify(body);
      // NIP-98 `u` is the public URL; the test client reaches the server on loopback.
      const publicUrl = `https://push.example.com/v1${path}`;
      const auth = await signNip98(
        { signEvent: async (t) => finalizeEvent(t, sk) },
        { url: publicUrl, method, ...(text !== undefined ? { body: text } : {}) },
      );
      return call(
        h.api(path),
        method,
        {
          Authorization: auth,
          ...(text !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        text,
      );
    },
    async bearer(token, method, path, body) {
      const text = body === undefined ? undefined : JSON.stringify(body);
      return call(
        h.api(path),
        method,
        {
          Authorization: `Bearer ${token}`,
          ...(text !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        text,
      );
    },
    async subscribe(sk, device, extra = {}) {
      const r = await h.nip98(sk, "POST", "/subscriptions", {
        endpoint: device.endpoint,
        keys: device.keys,
        vapid_public_key: vapid.publicKey,
        ...extra,
      });
      if (r.status !== 201 && r.status !== 200) {
        throw new Error(`create failed ${r.status} ${JSON.stringify(r.body)}`);
      }
      return r.body as unknown as Settings & { token: string };
    },
    async ready() {
      await waitFor(() => h.gateway.health().ok, 8000, "gateway caught up");
    },
  };
  return h;
};

/** Wire REQ ids per connection (`ra:` anonymous, `rp:` privileged). */
export const isWireOf = (subId: string, conn: "anon" | "priv"): boolean =>
  subId.startsWith(conn === "anon" ? "ra:" : "rp:");

/**
 * Whether a wire REQ's filters carry `pubkey`'s logical REQ for `group` (DM kinds include
 * 1059, public kinds do not): wires are found by their filters, not by subscription ids.
 */
export const carries = (
  filters: Record<string, unknown>[],
  pubkey: string,
  group: "public" | "dm",
): boolean =>
  filters.some(
    (f) =>
      ((f["#p"] as string[] | undefined) ?? []).includes(pubkey) &&
      ((f.kinds as number[] | undefined) ?? []).includes(1059) === (group === "dm"),
  );

/** The relay's received REQs that carry `pubkey`'s logical REQ (group, connection). */
export const wireReqs = (
  relay: TestRelay,
  pubkey: string,
  group: "public" | "dm",
  conn: "anon" | "priv",
  from = 0,
): { subId: string; filters: Record<string, unknown>[] }[] =>
  relay.reqs
    .slice(from)
    .filter((r) => isWireOf(r.subId, conn) && carries(r.filters, pubkey, group));

/** Sends `CLOSED` for the open wires that carry `pubkey`'s logical REQ (group, connection). */
export const closeWires = (
  relay: TestRelay,
  pubkey: string,
  group: "public" | "dm",
  conn: "anon" | "priv",
  message: string,
): number =>
  relay.closeSubsWhere(
    (id, filters) => isWireOf(id, conn) && carries(filters, pubkey, group),
    message,
  );

export const note = (
  sk: Uint8Array,
  tags: string[][],
  content = "hello",
  createdAt = unixNow(),
  kind = 1,
): NostrEvent => finalizeEvent({ kind, created_at: createdAt, tags, content }, sk);
