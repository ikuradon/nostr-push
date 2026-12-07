/**
 * NIP-9A (nostr-protocol/nips PR #2194, read at revision 8034a82) helpers: relay discovery
 * and the callback challenge answer.
 */

/** The NIP-9A revision this implementation follows. */
export const NIP9A_REVISION = "8034a82";

/** The `supported_nips` entry a NIP-9A relay MUST advertise (a string, not a number). */
export const NIP9A_SUPPORTED_NIPS_ENTRY = "9a";

/**
 * Largest challenge, in UTF-8 bytes after percent-decoding, that {@link answerChallenge} echoes.
 * Local policy, not interop: NIP-9A sets no bound. Relays typically send 16–32 random bytes.
 */
export const MAX_CHALLENGE_BYTES = 4096;

/**
 * Whether a relay's NIP-11 document advertises NIP-9A: `supported_nips` contains the string
 * `"9a"`. Any other field (for example a boolean `nip9a`) is ignored.
 */
export const supports9a = (nip11: unknown): boolean => {
  if (typeof nip11 !== "object" || nip11 === null) {
    return false;
  }
  const nips = (nip11 as { supported_nips?: unknown }).supported_nips;
  return Array.isArray(nips) && nips.includes(NIP9A_SUPPORTED_NIPS_ENTRY);
};

export type ChallengeAnswer = { status: 200; body: string } | { status: 400 };

/**
 * Answers `GET <callback>?challenge=<c>`. `query` is the raw query string, with or without the
 * leading `?`. The value is percent-decoded (RFC 3986: `+` stays `+`) and echoed exactly, with
 * nothing appended. The first `challenge` parameter wins. `400` when it is absent or empty, not
 * valid percent-encoded UTF-8, or longer than {@link MAX_CHALLENGE_BYTES} (the empty and size
 * refusals are local policy; any refusal fails the relay's verification).
 */
export const answerChallenge = (query: string): ChallengeAnswer => {
  const q = query.startsWith("?") ? query.slice(1) : query;
  for (const part of q.split("&")) {
    if (!part.startsWith("challenge=")) {
      continue;
    }
    let value: string;
    try {
      value = decodeURIComponent(part.slice("challenge=".length));
    } catch {
      return { status: 400 };
    }
    if (value === "" || new TextEncoder().encode(value).length > MAX_CHALLENGE_BYTES) {
      return { status: 400 };
    }
    return { status: 200, body: value };
  }
  return { status: 400 };
};

/**
 * Whether `url` has the form NIP-WP requires of an issued callback URL: absolute `https`, a host,
 * no query and no fragment, so a relay can append `?challenge=<c>` unambiguously. Userinfo is
 * also refused (local policy, not a NIP-WP rule).
 */
export const isCallbackUrl = (url: string): boolean => {
  if (url.includes("?") || url.includes("#")) {
    return false;
  }
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname !== "" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
};
