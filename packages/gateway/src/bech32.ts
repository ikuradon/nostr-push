/**
 * Bech32 (BIP 173) without its limit of 90 characters, as lightning invoices (BOLT 11) and `lnurl1…`
 * addresses use it. The packages at hand read `npub` and the like, and nothing longer.
 */
const LETTERS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const CHECKSUM = 6;
/** An invoice has some 300 characters, one with many hints on the way to go 1,000. */
const MAX_LENGTH = 8192;

/** Over the prefix and all words; 1 where the last six are right. */
export const checksumOf = (prefix: string, words: readonly number[]): number => {
  const codes = [...prefix].map((letter) => letter.charCodeAt(0));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31), ...words].reduce(
    (sum, value) => {
      const next = ((sum & 0x1ffffff) << 5) ^ value;
      return GENERATOR.reduce((s, g, i) => ((sum >>> (25 + i)) & 1 ? s ^ g : s), next);
    },
    1,
  );
};

/** The prefix (in lower case) and what follows it, five bits each; `undefined` if it does not hold. */
export const bech32 = (text: string): { prefix: string; words: number[] } | undefined => {
  const lower = text.toLowerCase();
  if (text.length > MAX_LENGTH || (text !== lower && text !== text.toUpperCase())) {
    return undefined;
  }
  const at = lower.lastIndexOf("1");
  const prefix = lower.slice(0, Math.max(0, at));
  const words = [...lower.slice(at + 1)].map((letter) => LETTERS.indexOf(letter));
  if (
    !/^[!-~]+$/.test(prefix) ||
    words.length < CHECKSUM ||
    words.includes(-1) ||
    checksumOf(prefix, words) !== 1
  ) {
    return undefined;
  }
  return { prefix, words: words.slice(0, -CHECKSUM) };
};

/** Five bits each as bytes; what is left over at the end is filling. */
export const bytesOf = (words: readonly number[]): Buffer => {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const word of words) {
    value = ((value << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(out);
};
