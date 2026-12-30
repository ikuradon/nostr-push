/**
 * A made-up Apple: APNs' provider API as far as a bridge meets it, over HTTP/2 without TLS. It
 * checks the provider token, the topic and the headers as Apple documents them, answers what it
 * is told, and writes down what came.
 */
import { generateKeyPairSync, type KeyObject, randomUUID, verify } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import type { ApnsKey } from "../../src/config.ts";

export type AppleAnswer =
  | {
      status: number;
      reason?: string;
      /** With `410`: milliseconds since 1970, as Apple counts them. */
      timestamp?: number;
      /** `Retry-After`. */
      retryAfter?: number;
    }
  /** No answer at all. */
  | "silence"
  /** The connection ends while the push is under way. */
  | "cut";

export interface Received {
  deviceToken: string;
  headers: http2.IncomingHttpHeaders;
  payload: string;
  answered: AppleAnswer;
}

/**
 * An answer as one types it: `silence`, `cut`, or a status with Apple's reason and a number: the
 * `Retry-After`, or with `410` the time, which is now unless it is given.
 */
export const parseAnswer = (line: string): AppleAnswer | undefined => {
  const word = line.trim();
  if (word === "silence" || word === "cut") {
    return word;
  }
  const m = /^([2-5]\d\d)(?:\s+([A-Za-z]+))?(?:\s+(\d+))?$/.exec(word);
  if (!m) {
    return undefined;
  }
  const [status, reason, number] = [Number(m[1]), m[2], m[3] && Number(m[3])];
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(status === 410 ? { timestamp: number || Date.now() } : {}),
    ...(status !== 410 && number ? { retryAfter: number } : {}),
  };
};

/** A throwaway key as Apple gives them out, and what Apple keeps of it. */
export const appleKey = (keyId: string): ApnsKey & { publicKey: KeyObject } => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { keyId, key: privateKey, publicKey };
};

const MAX_PAYLOAD_BYTES = 4096;

export class MadeUpApple {
  readonly received: Received[] = [];
  /** Answers for the next pushes that are in order; `200` when there is none. */
  readonly answers: AppleAnswer[] = [];
  /** Connections opened so far. */
  connections = 0;
  readonly #teamId: string;
  readonly #topic: string;
  readonly #keys: Map<string, KeyObject>;
  readonly #now: () => number;
  readonly #onPush: ((push: Received) => void) | undefined;
  readonly #sessions = new Set<http2.ServerHttp2Session>();
  #server: http2.Http2Server | undefined;
  url = "";

  constructor(opts: {
    teamId: string;
    topic: string;
    keys: { keyId: string; publicKey: KeyObject }[];
    now?: () => number;
    onPush?: (push: Received) => void;
  }) {
    this.#teamId = opts.teamId;
    this.#topic = opts.topic;
    this.#keys = new Map(opts.keys.map((k) => [k.keyId, k.publicKey]));
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#onPush = opts.onPush;
  }

  /** The pushes of one type that reached the phone. */
  delivered(pushType: "alert" | "background"): Received[] {
    return this.received.filter(
      (r) =>
        r.headers["apns-push-type"] === pushType &&
        typeof r.answered === "object" &&
        r.answered.status === 200,
    );
  }

  async start(port = 0): Promise<void> {
    const server = http2.createServer();
    server.on("session", (s) => {
      this.connections += 1;
      this.#sessions.add(s);
      s.on("close", () => this.#sessions.delete(s));
      s.on("error", () => {});
    });
    server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on("error", () => {});
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => this.#push(stream, headers, Buffer.concat(chunks)));
    });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
    this.#server = server;
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.#sessions) {
      s.destroy();
    }
    await new Promise<void>((r) => (this.#server ? this.#server.close(() => r()) : r()));
  }

  #push(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders, body: Buffer): void {
    const answer = this.#refusal(headers, body) ?? this.answers.shift() ?? { status: 200 };
    const push = {
      deviceToken: /^\/3\/device\/([^/]*)$/.exec(headers[":path"] ?? "")?.[1] ?? "",
      headers,
      payload: body.toString("utf8"),
      answered: answer,
    };
    this.received.push(push);
    this.#onPush?.(push);
    if (answer === "silence") {
      return;
    }
    if (answer === "cut") {
      stream.session?.destroy();
      return;
    }
    stream.respond({
      ":status": answer.status,
      "apns-id": randomUUID().toUpperCase(),
      ...(answer.retryAfter !== undefined ? { "retry-after": String(answer.retryAfter) } : {}),
    });
    const { reason, timestamp } = answer;
    stream.end(reason === undefined ? undefined : JSON.stringify({ reason, timestamp }));
  }

  /** What Apple would find wrong with the request itself. */
  #refusal(h: http2.IncomingHttpHeaders, body: Buffer): AppleAnswer | undefined {
    if (h[":method"] !== "POST") {
      return { status: 405, reason: "MethodNotAllowed" };
    }
    const path = /^\/3\/device\/([^/]*)$/.exec(h[":path"] ?? "");
    if (!path) {
      return { status: 404, reason: "BadPath" };
    }
    const authorized = this.#provider(h.authorization);
    if (authorized) {
      return { status: 403, reason: authorized };
    }
    const type = h["apns-push-type"];
    const bad =
      (path[1] === "" && "MissingDeviceToken") ||
      (!/^([0-9a-f]{2})+$/i.test(path[1] as string) && "BadDeviceToken") ||
      (h["apns-topic"] === undefined && "MissingTopic") ||
      (h["apns-topic"] !== this.#topic && "TopicDisallowed") ||
      (type !== "alert" && type !== "background" && "InvalidPushType") ||
      (!["1", "5", "10"].includes(String(h["apns-priority"])) && "BadPriority") ||
      (type === "background" && h["apns-priority"] !== "5" && "BadPriority") ||
      (!/^\d+$/.test(String(h["apns-expiration"])) && "BadExpirationDate") ||
      (body.length === 0 && "PayloadEmpty");
    if (bad) {
      return { status: 400, reason: bad };
    }
    return body.length > MAX_PAYLOAD_BYTES ? { status: 413, reason: "PayloadTooLarge" } : undefined;
  }

  /** The reason to refuse the provider token, if there is one. */
  #provider(authorization: string | undefined): string | undefined {
    const parts = /^bearer ([^.]+)\.([^.]+)\.([^.]+)$/i.exec(authorization ?? "");
    if (!parts) {
      return "MissingProviderToken";
    }
    try {
      const [, header, claims, signature] = parts as unknown as [string, string, string, string];
      const read = (part: string) =>
        JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
      const { alg, kid } = read(header);
      const { iss, iat } = read(claims);
      const key = this.#keys.get(String(kid));
      if (
        !key ||
        alg !== "ES256" ||
        iss !== this.#teamId ||
        !verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          { key, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url"),
        )
      ) {
        return "InvalidProviderToken";
      }
      return Math.abs(this.#now() - Number(iat)) > 3600 ? "ExpiredProviderToken" : undefined;
    } catch {
      return "InvalidProviderToken";
    }
  }
}
