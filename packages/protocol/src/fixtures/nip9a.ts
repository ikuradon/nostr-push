/**
 * NIP-9A interop fixtures (revision 8034a82). Non-normative: NIP-9A fixes only that the relay
 * appends a random `challenge` query parameter and requires a `2xx` whose body is exactly the
 * challenge. NIP-WP adds the callback URL form and RFC 3986 decoding. `nip11Vectors`,
 * `callbackVectors` and `challengeVectors` are portable interop vectors; `localChallengeVectors`
 * encode the reference gateway's own policy (size bound, empty challenge) and are not interop.
 */
import { MAX_CHALLENGE_BYTES } from "../nip9a.ts";

/** NIP-11 documents and whether each advertises NIP-9A. */
export const nip11Vectors: { name: string; doc: unknown; supports9a: boolean }[] = [
  {
    name: "string 9a among integers",
    doc: { name: "relay.example.com", supported_nips: [1, 11, 42, 65, "9a"] },
    supports9a: true,
  },
  {
    name: "boolean nip9a field only (not a NIP-9A signal)",
    doc: { name: "relay.example.com", supported_nips: [1, 11, 42], nip9a: true },
    supports9a: false,
  },
  { name: "no supported_nips", doc: { name: "relay.example.com" }, supports9a: false },
  { name: "number 9 only", doc: { supported_nips: [9] }, supports9a: false },
  {
    name: "uppercase 9A (upstream writes 9a)",
    doc: { supported_nips: [1, "9A"] },
    supports9a: false,
  },
  { name: "padded string", doc: { supported_nips: [" 9a"] }, supports9a: false },
  { name: "nested array", doc: { supported_nips: [["9a"]] }, supports9a: false },
  { name: "supported_nips is a string", doc: { supported_nips: "9a" }, supports9a: false },
  {
    name: "supported_nips is an object",
    doc: { supported_nips: { "9a": true } },
    supports9a: false,
  },
  { name: "supported_nips is null", doc: { supported_nips: null }, supports9a: false },
  { name: "document is null", doc: null, supports9a: false },
  { name: "document is an array", doc: ["9a"], supports9a: false },
  { name: "not an object", doc: "9a", supports9a: false },
];

const SECRET = "Q2FsbGJhY2tTZWNyZXQxMjM0NTY3ODkw";

/** The callback URL the gateway issues (no query of its own). */
export const challengeCallback = `https://push.example.com/v1/9a/${SECRET}`;

/**
 * Issued callback URLs and whether NIP-WP allows them; for allowed ones, the `GET` a relay sends
 * for `challenge` (appended as `?challenge=` plus the percent-encoded value).
 */
export const callbackVectors: {
  name: string;
  callback: string;
  valid: boolean;
  challenge?: string;
  get?: string;
}[] = [
  {
    name: "secret in the path",
    callback: challengeCallback,
    valid: true,
    challenge: "Zm9vYmFyMTIzNDU2Nzg5MA",
    get: `${challengeCallback}?challenge=Zm9vYmFyMTIzNDU2Nzg5MA`,
  },
  {
    name: "standard base64 challenge is percent-encoded by the relay",
    callback: challengeCallback,
    valid: true,
    challenge: "ab+cd/ef==",
    get: `${challengeCallback}?challenge=ab%2Bcd%2Fef%3D%3D`,
  },
  { name: "query in the callback", callback: `${challengeCallback}?t=1`, valid: false },
  { name: "empty query", callback: `${challengeCallback}?`, valid: false },
  { name: "fragment", callback: `${challengeCallback}#x`, valid: false },
  { name: "plain http", callback: `http://push.example.com/v1/9a/${SECRET}`, valid: false },
  { name: "userinfo", callback: `https://u:p@push.example.com/v1/9a/${SECRET}`, valid: false },
  { name: "not absolute", callback: `/v1/9a/${SECRET}`, valid: false },
];

export interface ChallengeVector {
  name: string;
  url: string;
  status: 200 | 400;
  body?: string;
}

/**
 * Portable: `GET` requests a relay sends to {@link challengeCallback} and the answer any NIP-WP
 * gateway that accepts the challenge gives (`200`, body exactly the decoded value).
 */
export const challengeVectors: ChallengeVector[] = [
  {
    name: "base64url, 16 random bytes",
    url: `${challengeCallback}?challenge=Zm9vYmFyMTIzNDU2Nzg5MA`,
    status: 200,
    body: "Zm9vYmFyMTIzNDU2Nzg5MA",
  },
  {
    name: "hex, 32 random bytes",
    url: `${challengeCallback}?challenge=${"a1".repeat(32)}`,
    status: 200,
    body: "a1".repeat(32),
  },
  {
    name: "percent-encoded characters are decoded",
    url: `${challengeCallback}?challenge=ab%2Bcd%2Fef%3D%3D`,
    status: 200,
    body: "ab+cd/ef==",
  },
  {
    name: "a raw plus stays a plus (RFC 3986, not form encoding)",
    url: `${challengeCallback}?challenge=ab+cd`,
    status: 200,
    body: "ab+cd",
  },
  {
    name: "percent-encoded UTF-8 is decoded",
    url: `${challengeCallback}?challenge=%C3%A9t%C3%A9`,
    status: 200,
    body: "\u00e9t\u00e9",
  },
];

/**
 * Local policy of the reference gateway (`answerChallenge`): tolerance and refusals. Not interop;
 * another gateway may answer differently, and any refusal fails the relay's verification.
 */
export const localChallengeVectors: ChallengeVector[] = [
  {
    name: "challenge after another parameter is still found",
    url: `${challengeCallback}?x=1&challenge=Zm9v`,
    status: 200,
    body: "Zm9v",
  },
  {
    name: "the first challenge parameter wins",
    url: `${challengeCallback}?challenge=first&challenge=second`,
    status: 200,
    body: "first",
  },
  {
    name: "longer than 1024 bytes is still echoed",
    url: `${challengeCallback}?challenge=${"z".repeat(2048)}`,
    status: 200,
    body: "z".repeat(2048),
  },
  {
    name: "exactly at the bound",
    url: `${challengeCallback}?challenge=${"z".repeat(MAX_CHALLENGE_BYTES)}`,
    status: 200,
    body: "z".repeat(MAX_CHALLENGE_BYTES),
  },
  {
    name: "one byte over the bound",
    url: `${challengeCallback}?challenge=${"z".repeat(MAX_CHALLENGE_BYTES + 1)}`,
    status: 400,
  },
  {
    name: "two-byte characters exactly at the bound",
    url: `${challengeCallback}?challenge=${"%C3%A9".repeat(MAX_CHALLENGE_BYTES / 2)}`,
    status: 200,
    body: "\u00e9".repeat(MAX_CHALLENGE_BYTES / 2),
  },
  {
    name: "two-byte characters one byte over the bound",
    url: `${challengeCallback}?challenge=${"%C3%A9".repeat(MAX_CHALLENGE_BYTES / 2)}z`,
    status: 400,
  },
  { name: "empty challenge", url: `${challengeCallback}?challenge=`, status: 400 },
  { name: "challenge without =", url: `${challengeCallback}?challenge`, status: 400 },
  { name: "no challenge parameter", url: `${challengeCallback}?x=1`, status: 400 },
  { name: "no query", url: challengeCallback, status: 400 },
  {
    name: "truncated percent-encoding",
    url: `${challengeCallback}?challenge=%E0%A4%A`,
    status: 400,
  },
  { name: "invalid UTF-8", url: `${challengeCallback}?challenge=%C0%AF`, status: 400 },
];
