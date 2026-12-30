/**
 * APNs provider API over HTTP/2 with token-based (ES256 JWT) authentication. The bridge talks
 * to it through the `ApnsSender` interface so tests can substitute a fake.
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import http2 from "node:http2";
import { base64urlEncode, utf8Encode } from "@nostr-push/protocol";
import type { ApnsCredentials } from "./config.ts";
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
}

export interface ApnsSender {
  send(req: ApnsRequest): Promise<ApnsResponse>;
  close(): void;
}

/** Provider authentication token, refreshed every 50 minutes (APNs accepts 20–60). */
export class ApnsTokenProvider {
  readonly #creds: ApnsCredentials;
  readonly #key: KeyObject;
  readonly #now: () => number;
  #cached: { token: string; at: number } | undefined;

  constructor(creds: ApnsCredentials, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#creds = creds;
    this.#key = createPrivateKey(creds.privateKeyPem);
    this.#now = now;
  }

  token(): string {
    const now = this.#now();
    if (this.#cached && now - this.#cached.at < 3000) {
      return this.#cached.token;
    }
    const enc = (o: unknown) => base64urlEncode(utf8Encode(JSON.stringify(o)));
    const input = `${enc({ alg: "ES256", kid: this.#creds.keyId })}.${enc({ iss: this.#creds.teamId, iat: now })}`;
    const sig = sign("sha256", Buffer.from(input), { key: this.#key, dsaEncoding: "ieee-p1363" });
    const token = `${input}.${base64urlEncode(new Uint8Array(sig))}`;
    this.#cached = { token, at: now };
    return token;
  }

  /** Forces a new token after APNs answers `ExpiredProviderToken`. */
  invalidate(): void {
    this.#cached = undefined;
  }
}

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

export class Http2ApnsClient implements ApnsSender {
  readonly #urls: { production: string; sandbox: string };
  readonly #tokens: ApnsTokenProvider;
  readonly #timeoutMs: number;
  readonly #sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(opts: {
    urls: { production: string; sandbox: string };
    tokens: ApnsTokenProvider;
    timeoutMs?: number;
  }) {
    this.#urls = opts.urls;
    this.#tokens = opts.tokens;
    this.#timeoutMs = opts.timeoutMs ?? 10000;
  }

  #session(url: string): http2.ClientHttp2Session {
    const cur = this.#sessions.get(url);
    if (cur && !cur.closed && !cur.destroyed) {
      return cur;
    }
    const s = http2.connect(url);
    s.on("error", () => this.#sessions.delete(url));
    s.on("close", () => this.#sessions.delete(url));
    s.on("goaway", () => this.#sessions.delete(url));
    this.#sessions.set(url, s);
    return s;
  }

  async send(req: ApnsRequest): Promise<ApnsResponse> {
    const res = await this.#once(req);
    if (res.status === 403 && res.reason === "ExpiredProviderToken") {
      this.#tokens.invalidate();
      return this.#once(req);
    }
    return res;
  }

  #once(req: ApnsRequest): Promise<ApnsResponse> {
    const url = this.#urls[req.environment];
    return new Promise((resolve, reject) => {
      let stream: http2.ClientHttp2Stream;
      try {
        stream = this.#session(url).request({
          ":method": "POST",
          ":path": `/3/device/${encodeURIComponent(req.deviceToken)}`,
          authorization: `bearer ${this.#tokens.token()}`,
          "content-type": "application/json",
          ...req.headers,
        });
      } catch (e) {
        reject(e);
        return;
      }
      const timer = setTimeout(() => stream.close(http2.constants.NGHTTP2_CANCEL), this.#timeoutMs);
      let status = 0;
      let headers: http2.IncomingHttpHeaders = {};
      const chunks: Buffer[] = [];
      stream.on("response", (h) => {
        headers = h;
        status = Number(h[":status"]);
      });
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      stream.on("close", () => {
        clearTimeout(timer);
        if (status === 0) {
          reject(new Error("apns stream closed without response"));
          return;
        }
        let reason: string | undefined;
        if (chunks.length > 0) {
          try {
            reason = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: string })
              .reason;
          } catch {
            reason = undefined;
          }
        }
        const apnsId = headers["apns-id"];
        const retryAfter = retryAfterOf(headers["retry-after"]);
        resolve({
          status,
          ...(reason ? { reason } : {}),
          ...(typeof apnsId === "string" ? { apnsId } : {}),
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        });
      });
      stream.end(req.payload);
    });
  }

  close(): void {
    for (const s of this.#sessions.values()) {
      s.close();
    }
    this.#sessions.clear();
  }
}
