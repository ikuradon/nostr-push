/** The private mute list as sent to a gateway (design 263): valid `p` tags only. */

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The valid `p` tags of `tags` (the decrypted content of a kind 10000), deduplicated in order,
 * as `[["p", hex], …]` JSON. Anything but an array of string arrays throws `TypeError`.
 */
export const privateList = (tags: unknown): string => {
  if (
    !Array.isArray(tags) ||
    !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  ) {
    throw new TypeError("private mutes take an array of tags (string arrays)");
  }
  const pubkeys = new Set<string>();
  for (const [name, value] of tags as string[][]) {
    if (name === "p" && value !== undefined && HEX64.test(value)) {
      pubkeys.add(value);
    }
  }
  return JSON.stringify([...pubkeys].map((p) => ["p", p]));
};
