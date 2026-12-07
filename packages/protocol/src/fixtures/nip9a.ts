/**
 * NIP-9A interop fixtures (revision 8034a82). Non-normative: NIP-9A fixes only that the relay
 * appends a random `challenge` query parameter and requires a `2xx` whose body is exactly the
 * challenge. The values below are what a conforming exchange looks like.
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
  { name: "not an object", doc: "9a", supports9a: false },
];

const SECRET = "Q2FsbGJhY2tTZWNyZXQxMjM0NTY3ODkw";

/** The callback URL the gateway issues (no query of its own). */
export const challengeCallback = `https://push.example.com/v1/9a/${SECRET}`;

/** `GET` requests a relay sends to {@link challengeCallback}, and the gateway's answer. */
export const challengeVectors: {
  name: string;
  url: string;
  status: 200 | 400;
  body?: string;
}[] = [
  {
    name: "base64url, 16 random bytes (interoperable form)",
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
    name: "challenge after another parameter",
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
    name: "at the reference bound",
    url: `${challengeCallback}?challenge=${"z".repeat(MAX_CHALLENGE_BYTES)}`,
    status: 200,
    body: "z".repeat(MAX_CHALLENGE_BYTES),
  },
  {
    name: "over the reference bound (local policy)",
    url: `${challengeCallback}?challenge=${"z".repeat(MAX_CHALLENGE_BYTES + 1)}`,
    status: 400,
  },
  {
    name: "empty challenge is echoed as empty",
    url: `${challengeCallback}?challenge=`,
    status: 200,
    body: "",
  },
  { name: "no challenge parameter", url: `${challengeCallback}?x=1`, status: 400 },
  {
    name: "malformed percent-encoding",
    url: `${challengeCallback}?challenge=%E0%A4%A`,
    status: 400,
  },
];
