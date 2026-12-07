/**
 * NIP-98 HTTP auth with the NIP-WP additions: `created_at` within 300 s, a `payload` tag
 * whenever there is a body, a `d` tag with at least 64 random bits, `u` equal to the full
 * URL including query, single-use event ids (the replay store is the caller's).
 */
import { KIND, NIP98_MAX_SKEW_SECONDS } from "./constants.ts";
import { base64Decode, base64Encode, randomId, utf8Decode, utf8Encode } from "./encoding.ts";
import { type EventTemplate, firstTag, type NostrEvent, unixNow, verifyEvent } from "./event.ts";
import { sha256Hex } from "./hash.ts";
import type { Nip07Signer } from "./signer.ts";

export type HttpBody = string | Uint8Array | undefined;

const bodyBytes = (body: HttpBody): Uint8Array | undefined => {
  if (body === undefined) {
    return undefined;
  }
  const b = typeof body === "string" ? utf8Encode(body) : body;
  return b.length > 0 ? b : undefined;
};

export interface Nip98Request {
  url: string;
  method: string;
  body?: HttpBody;
}

export const buildNip98Template = (
  req: Nip98Request,
  opts: { now?: number; d?: string } = {},
): EventTemplate => {
  const tags: string[][] = [
    ["u", req.url],
    ["method", req.method.toUpperCase()],
  ];
  const b = bodyBytes(req.body);
  if (b) {
    tags.push(["payload", sha256Hex(b)]);
  }
  tags.push(["d", opts.d ?? randomId(128)]);
  return { kind: KIND.httpAuth, created_at: opts.now ?? unixNow(), tags, content: "" };
};

export const nip98Header = (event: NostrEvent): string =>
  `Nostr ${base64Encode(utf8Encode(JSON.stringify(event)))}`;

/** Builds and signs the auth event for exactly these request bytes. */
export const signNip98 = async (
  signer: Pick<Nip07Signer, "signEvent">,
  req: Nip98Request,
  opts: { now?: number } = {},
): Promise<string> => nip98Header(await signer.signEvent(buildNip98Template(req, opts)));

export type Nip98Failure =
  | "missing"
  | "malformed"
  | "signature"
  | "kind"
  | "stale"
  | "url"
  | "method"
  | "payload"
  | "d"
  | "replay";

export type Nip98Result =
  | { ok: true; pubkey: string; event: NostrEvent }
  | { ok: false; reason: Nip98Failure };

export interface Nip98InspectOptions extends Nip98Request {
  now?: number;
  maxSkewSeconds?: number;
}

export interface Nip98VerifyOptions extends Nip98InspectOptions {
  /**
   * Replay store (required): atomically returns true if the event id was already used and
   * records it otherwise. Ids must be remembered for at least twice the skew window.
   */
  checkAndRemember: (id: string, createdAt: number) => boolean | Promise<boolean>;
}

/** Minimum `d` length: 64 bits in unpadded base64url is 11 characters (hex would be 16). */
export const NIP98_MIN_D_LENGTH = 11;

export const parseNip98Header = (header: string | null | undefined): NostrEvent | undefined => {
  if (!header) {
    return undefined;
  }
  const m = /^Nostr\s+([A-Za-z0-9+/=]+)\s*$/.exec(header);
  if (!m) {
    return undefined;
  }
  try {
    return JSON.parse(utf8Decode(base64Decode(m[1] as string))) as NostrEvent;
  } catch {
    return undefined;
  }
};

/**
 * Stateless inspection: signature, kind, time window, `u`, `method`, `payload` and `d`. It does
 * NOT protect against replay; use `verifyNip98` to authenticate a request.
 */
export const inspectNip98 = (
  header: string | null | undefined,
  opts: Nip98InspectOptions,
): Nip98Result => {
  if (!header) {
    return { ok: false, reason: "missing" };
  }
  const event = parseNip98Header(header);
  if (!event) {
    return { ok: false, reason: "malformed" };
  }
  if (!verifyEvent(event)) {
    return { ok: false, reason: "signature" };
  }
  if (event.kind !== KIND.httpAuth) {
    return { ok: false, reason: "kind" };
  }
  const now = opts.now ?? unixNow();
  if (Math.abs(now - event.created_at) > (opts.maxSkewSeconds ?? NIP98_MAX_SKEW_SECONDS)) {
    return { ok: false, reason: "stale" };
  }
  if (firstTag(event, "u")?.[1] !== opts.url) {
    return { ok: false, reason: "url" };
  }
  if (firstTag(event, "method")?.[1]?.toUpperCase() !== opts.method.toUpperCase()) {
    return { ok: false, reason: "method" };
  }
  const b = bodyBytes(opts.body);
  const payload = firstTag(event, "payload")?.[1];
  if (b ? payload !== sha256Hex(b) : payload !== undefined && payload !== sha256Hex("")) {
    return { ok: false, reason: "payload" };
  }
  const d = firstTag(event, "d")?.[1];
  if (d === undefined || d.length < NIP98_MIN_D_LENGTH) {
    return { ok: false, reason: "d" };
  }
  return { ok: true, pubkey: event.pubkey, event };
};

/** Authenticates a request: `inspectNip98` plus mandatory single-use enforcement. */
export const verifyNip98 = async (
  header: string | null | undefined,
  opts: Nip98VerifyOptions,
): Promise<Nip98Result> => {
  if (typeof opts.checkAndRemember !== "function") {
    throw new TypeError("verifyNip98 requires a checkAndRemember replay store");
  }
  const r = inspectNip98(header, opts);
  if (!r.ok) {
    return r;
  }
  if (await opts.checkAndRemember(r.event.id, r.event.created_at)) {
    return { ok: false, reason: "replay" };
  }
  return r;
};
