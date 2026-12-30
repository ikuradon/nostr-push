/**
 * APNs provider API over HTTP/2 with token-based (ES256 JWT) authentication. The bridge talks
 * to it through the `ApnsSender` interface so tests can substitute a fake.
 */
import { type KeyObject, sign } from "node:crypto";
import http2 from "node:http2";
import { base64urlEncode, utf8Encode } from "@nostr-push/protocol";
import type { ApnsCredentials, ApnsKey } from "./config.ts";
import type { Metrics } from "./metrics.ts";
import type { ApnsEnvironment } from "./store.ts";

export interface ApnsRequest {
  environment: ApnsEnvironment;
  deviceToken: string;
  /** `apns-*` headers. */
  headers: Record<string, string>;
  payload: string;
}

export interface ApnsResponse {
  status: number;
  /** APNs `reason` from the JSON error body. */
  reason?: string;
  apnsId?: string;
  retryAfter?: number;
  /** With `410`: when APNs last knew the token as no longer valid (unix seconds). */
  goneAt?: number;
}

export interface ApnsSender {
  send(req: ApnsRequest): Promise<ApnsResponse>;
  close(): void;
}

/** A sender whose answers are counted. */
export const counted = (apns: ApnsSender, metrics: Metrics): ApnsSender => ({
  async send(req) {
    const pushType = req.headers["apns-push-type"] ?? "";
    try {
      const res = await apns.send(req);
      metrics.apns(req.environment, pushType, res.status, res.reason);
      return res;
    } catch (e) {
      metrics.apns(req.environment, pushType, "none");
      throw e;
    }
  },
  close: () => apns.close(),
});

/** APNs refuses a token older than an hour, and a new one within 20 minutes of the last. */
const RENEW_AFTER_SECONDS = 3000;
const RENEW_AT_MOST_EVERY_SECONDS = 1200;

/** The provider token of one key: one for all pushes under it, on every connection. */
export class ApnsTokenProvider {
  readonly #teamId: string;
  readonly #keyId: string;
  readonly #key: KeyObject;
  readonly #now: () => number;
  #cached: { token: string; at: number } | undefined;

  constructor(
    teamId: string,
    key: ApnsKey,
    now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.#teamId = teamId;
    this.#keyId = key.keyId;
    this.#key = key.key;
    this.#now = now;
  }

  token(): string {
    const now = this.#now();
    if (this.#cached && now - this.#cached.at < RENEW_AFTER_SECONDS) {
      return this.#cached.token;
    }
    const enc = (o: unknown) => base64urlEncode(utf8Encode(JSON.stringify(o)));
    const input = `${enc({ alg: "ES256", kid: this.#keyId })}.${enc({ iss: this.#teamId, iat: now })}`;
    const sig = sign("sha256", Buffer.from(input), { key: this.#key, dsaEncoding: "ieee-p1363" });
    const token = `${input}.${base64urlEncode(new Uint8Array(sig))}`;
    this.#cached = { token, at: now };
    return token;
  }

  /**
   * APNs called `token` expired: whether another one can be tried. A token that is still young
   * means that this machine's clock is wrong; a new one for each push would only bring
   * `TooManyProviderTokenUpdates` on top.
   */
  expired(token: string): boolean {
    if (this.#cached?.token !== token) {
      return true;
    }
    if (this.#now() - this.#cached.at < RENEW_AT_MOST_EVERY_SECONDS) {
      return false;
    }
    this.#cached = undefined;
    return true;
  }
}

/** One provider for each environment that has a key; the same one where they share it. */
export const tokenProviders = (
  creds: ApnsCredentials | undefined,
  now?: () => number,
): Partial<Record<ApnsEnvironment, ApnsTokenProvider>> => {
  if (!creds) {
    return {};
  }
  const { sandbox, production } = creds.keys;
  const provider = (key: ApnsKey) => new ApnsTokenProvider(creds.teamId, key, now);
  const forProduction = production ? provider(production) : undefined;
  const forSandbox = sandbox === production ? forProduction : sandbox && provider(sandbox);
  return {
    ...(forProduction ? { production: forProduction } : {}),
    ...(forSandbox ? { sandbox: forSandbox } : {}),
  };
};

const retryAfterOf = (v: unknown): number | undefined => {
  if (typeof v !== "string") {
    return undefined;
  }
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) {
    return Math.ceil(n);
  }
  const d = Date.parse(v);
  return Number.isNaN(d) ? undefined : Math.max(0, Math.ceil((d - Date.now()) / 1000));
};

/** `{"reason": "...", "timestamp": <milliseconds>}`; empty for a success. */
const errorOf = (body: string): { reason?: string; goneAt?: number } => {
  try {
    const { reason, timestamp } = JSON.parse(body) as { reason?: unknown; timestamp?: unknown };
    return {
      // It goes into the log: a word as APNs lists them, nothing else.
      ...(typeof reason === "string" && /^\w{1,64}$/.test(reason) ? { reason } : {}),
      ...(typeof timestamp === "number" ? { goneAt: Math.floor(timestamp / 1000) } : {}),
    };
  } catch {
    return {};
  }
};

/**
 * What is on its way on a connection may finish. One that is still being set up is given up at once:
 * `close()` would wait for it, and it may never come about.
 */
const end = (session: http2.ClientHttp2Session): void => {
  if (session.connecting) {
    session.destroy(new Error("no connection to apns"));
  } else if (!session.closed) {
    session.close();
  }
};

export class Http2ApnsClient implements ApnsSender {
  readonly #urls: Record<ApnsEnvironment, string>;
  readonly #tokens: Partial<Record<ApnsEnvironment, ApnsTokenProvider>>;
  readonly #timeoutMs: number;
  readonly #sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(opts: {
    urls: Record<ApnsEnvironment, string>;
    tokens: Partial<Record<ApnsEnvironment, ApnsTokenProvider>>;
    timeoutMs?: number;
  }) {
    this.#urls = opts.urls;
    this.#tokens = opts.tokens;
    this.#timeoutMs = opts.timeoutMs ?? 10000;
  }

  /**
   * One connection for each environment, since APNs takes one key on each, and for each push
   * type: APNs closes a connection with too many refusals, and anybody can cause those with
   * invented device tokens. These go over the connection of the background pushes, so the
   * alerts are not held up.
   */
  #session(environment: ApnsEnvironment, pushType: string): [string, http2.ClientHttp2Session] {
    const name = `${environment} ${pushType}`;
    const cur = this.#sessions.get(name);
    if (cur && !cur.closed && !cur.destroyed) {
      return [name, cur];
    }
    const s = http2.connect(this.#urls[environment]);
    s.on("error", () => this.#drop(name, s));
    s.on("close", () => this.#drop(name, s));
    s.on("goaway", () => this.#drop(name, s));
    this.#sessions.set(name, s);
    return [name, s];
  }

  /** The next push opens a new connection; what is on its way on this one may still finish. */
  #drop(name: string, session: http2.ClientHttp2Session): void {
    if (this.#sessions.get(name) === session) {
      this.#sessions.delete(name);
    }
    if (!session.destroyed) {
      end(session);
    }
  }

  async send(req: ApnsRequest): Promise<ApnsResponse> {
    const provider = this.#tokens[req.environment];
    if (!provider) {
      return { status: 403, reason: "MissingProviderToken" };
    }
    const token = provider.token();
    const res = await this.#once(req, token);
    if (res.status === 403 && res.reason === "ExpiredProviderToken" && provider.expired(token)) {
      return this.#once(req, provider.token());
    }
    return res;
  }

  #once(req: ApnsRequest, token: string): Promise<ApnsResponse> {
    return new Promise((resolve, reject) => {
      const [name, session] = this.#session(req.environment, req.headers["apns-push-type"] ?? "");
      const stream = session.request({
        ":method": "POST",
        ":path": `/3/device/${encodeURIComponent(req.deviceToken)}`,
        authorization: `bearer ${token}`,
        "content-type": "application/json",
        ...req.headers,
      });
      const timer = setTimeout(() => {
        // A connection that died without a word would swallow every push after this one, too.
        this.#drop(name, session);
        stream.close(http2.constants.NGHTTP2_CANCEL);
      }, this.#timeoutMs);
      let headers: http2.IncomingHttpHeaders | undefined;
      const chunks: Buffer[] = [];
      stream.on("response", (h) => {
        headers = h;
      });
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      stream.on("close", () => {
        clearTimeout(timer);
        if (!headers) {
          reject(new Error("apns stream closed without response"));
          return;
        }
        const apnsId = headers["apns-id"];
        const retryAfter = retryAfterOf(headers["retry-after"]);
        resolve({
          status: Number(headers[":status"]),
          ...errorOf(Buffer.concat(chunks).toString("utf8")),
          ...(typeof apnsId === "string" ? { apnsId } : {}),
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        });
      });
      stream.end(req.payload);
    });
  }

  close(): void {
    for (const s of this.#sessions.values()) {
      end(s);
    }
    this.#sessions.clear();
  }
}
