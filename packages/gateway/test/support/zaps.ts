/** Zaps as a payer's client, a lightning address and a wallet make them together (NIP-57). */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type NostrEvent,
  unixNow,
} from "@nostr-push/protocol";
import { checksumOf } from "../../src/bech32.ts";

const LETTERS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** Bytes as words of five bits, filled up with zeros. */
export const wordsOf = (bytes: Uint8Array): number[] => {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((w) => Number.parseInt(w.padEnd(5, "0"), 2));
};

/** As `bech32` reads it, with its checksum. */
export const encode = (prefix: string, words: readonly number[]): string => {
  const sum = checksumOf(prefix, [...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const end = [25, 20, 15, 10, 5, 0].map((n) => (sum >> n) & 31);
  return `${prefix}1${[...words, ...end].map((w) => LETTERS[w]).join("")}`;
};

const field = (type: number, data: number[]): number[] => [
  type,
  data.length >> 5,
  data.length & 31,
  ...data,
];

export const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

/** An invoice (BOLT 11). `amount` as it stands in its prefix: `210n` is 21 sats. */
export const invoice = (
  amount: string,
  description: string,
  hash: Uint8Array = randomBytes(32),
): string =>
  encode(`lnbc${amount}`, [
    ...Array(7).fill(1),
    ...field(1, wordsOf(hash)),
    // An expiry, as a field that nobody asked about.
    ...field(6, [1, 2]),
    ...field(23, wordsOf(sha256(description))),
    ...Array(104).fill(0),
  ]);

export interface ZapParts {
  /** Who pays. */
  from: Uint8Array;
  /** Whom (hex). */
  to: string;
  /** Who signs the receipt. */
  server: Uint8Array;
  content?: string;
  /** In the invoice's prefix. */
  amount?: string;
  /** More tags of the request; those of the subject stand in the receipt too. */
  tags?: string[][];
  /** Changes what the receipt would have. */
  receipt?: Record<string, string>;
  hash?: Uint8Array;
  at?: number;
}

/** A receipt (`kind:9735`), with the payer's request in it. */
export const zapReceipt = (z: ZapParts): NostrEvent => {
  const { tags = [], amount = "210n", content = "", at = unixNow() } = z;
  const request = finalizeEvent(
    {
      kind: 9734,
      created_at: at,
      content,
      tags: [["p", z.to], ["relays", "wss://relay.example.com/"], ...tags],
    },
    z.from,
  );
  const description = JSON.stringify(request);
  const parts = { description, bolt11: invoice(amount, description, z.hash), ...z.receipt };
  return finalizeEvent(
    {
      kind: 9735,
      created_at: at,
      content: "",
      tags: [
        ["p", z.to],
        ...tags.filter(([name]) => name === "e" || name === "a"),
        ...Object.entries(parts),
      ],
    },
    z.server,
  );
};

/** A server with lightning addresses. */
export class AddressServer {
  readonly sk = generateSecretKey();
  readonly pubkey = getPublicKey(this.sk);
  /** Paths asked for. */
  readonly asked: string[] = [];
  /** The document it gives out. */
  document: Record<string, unknown> = {
    tag: "payRequest",
    callback: "https://pay.example.com/callback",
    allowsNostr: true,
    nostrPubkey: this.pubkey,
  };
  /** Takes the question and never answers. */
  silent = false;
  #http: Server | undefined;
  #port = 0;

  async start(): Promise<void> {
    const http = createServer((req, res) => {
      this.asked.push(req.url ?? "");
      if (!this.silent) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(this.document));
      }
    });
    this.#http = http;
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    this.#port = (http.address() as AddressInfo).port;
  }

  /** `lud06` of somebody with an address here: `lud16` stands for https alone. */
  lud06(name: string): string {
    const url = `http://127.0.0.1:${this.#port}/.well-known/lnurlp/${name}`;
    return encode("lnurl", wordsOf(Buffer.from(url)));
  }

  async stop(): Promise<void> {
    this.#http?.closeAllConnections();
    await new Promise((resolve) => this.#http?.close(resolve));
  }
}

/** Somebody's profile (`kind:0`). */
export const profile = (
  sk: Uint8Array,
  content: Record<string, unknown>,
  at = unixNow(),
): NostrEvent =>
  finalizeEvent({ kind: 0, created_at: at, tags: [], content: JSON.stringify(content) }, sk);
