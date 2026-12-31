/**
 * What a zap receipt (`kind:9735`, NIP-57) says, as far as it can be judged by itself: that the request
 * in it was signed, that the invoice was made for this request, and that nothing contradicts. Who may
 * sign receipts for somebody, and so whether anything was paid at all, is known from elsewhere
 * (`zap-keys.ts`).
 */
import { createHash } from "node:crypto";
import {
  isLowerHex,
  type NostrEvent,
  tagValues,
  verifyEvent,
  ZAP_REQUEST,
} from "@nostr-push/protocol";
import { bech32, bytesOf } from "./bech32.ts";
import { oncePerEvent } from "./mutes.ts";

export interface Zap {
  /** Who paid, what they wrote, and for what. */
  request: NostrEvent;
  /** Whom it is for. */
  to: string;
  msats: number;
  /** Names the payment, however many receipts there are of it. */
  paymentHash: string;
}

/** Millisats of one unit of an invoice's amount: a bitcoin, or a part of it. */
const UNITS = new Map([
  ["", 1e11],
  ["m", 1e8],
  ["u", 1e5],
  ["n", 100],
]);

/** `ln`, the network, the amount (BOLT 11). */
const AMOUNT = /^ln[a-z]+?(\d+)([munp]?)$/;
const TIMESTAMP_WORDS = 7;
const SIGNATURE_WORDS = 104;
/** Of both hashes. A field of another length is to be passed over. */
const HASH_WORDS = 52;
const PAYMENT_HASH = 1;
const DESCRIPTION_HASH = 23;

interface Invoice {
  msats: number;
  paymentHash: string;
  descriptionHash: string;
}

/** The three things that count here. Its signature says who gets the money, which nobody asked. */
export const readInvoice = (text: string): Invoice | undefined => {
  const { prefix = "", words = [] } = bech32(text) ?? {};
  const [, digits, unit = ""] = AMOUNT.exec(prefix) ?? [];
  // The smallest unit (`p`) is a tenth of a millisat, which cannot be paid: only whole ones count.
  const factor = UNITS.get(unit);
  const msats = factor === undefined ? Number(digits) / 10 : Number(digits) * factor;
  if (!Number.isSafeInteger(msats) || msats <= 0) {
    return undefined;
  }
  const hashes = new Map<number, string>();
  const end = words.length - SIGNATURE_WORDS;
  for (let at = TIMESTAMP_WORDS; at + 3 <= end; ) {
    const [type = 0, high = 0, low = 0] = words.slice(at, at + 3);
    const data = words.slice(at + 3, at + 3 + 32 * high + low);
    at += 3 + 32 * high + low;
    if (at <= end && data.length === HASH_WORDS && !hashes.has(type)) {
      hashes.set(type, bytesOf(data).toString("hex"));
    }
  }
  const paymentHash = hashes.get(PAYMENT_HASH);
  const descriptionHash = hashes.get(DESCRIPTION_HASH);
  return paymentHash && descriptionHash ? { msats, paymentHash, descriptionHash } : undefined;
};

const requestOf = (description: string): NostrEvent | undefined => {
  try {
    const event: unknown = JSON.parse(description);
    return verifyEvent(event) && event.kind === ZAP_REQUEST ? event : undefined;
  } catch {
    return undefined;
  }
};

/** The zap a receipt stands for, or `undefined` if it does not hold. */
export const readZap = oncePerEvent((receipt): Zap | undefined => {
  const [description = ""] = tagValues(receipt, "description");
  const [bolt11 = ""] = tagValues(receipt, "bolt11");
  const invoice = readInvoice(bolt11);
  // The cheap ones first: a signature takes a millisecond or two.
  if (invoice?.descriptionHash !== createHash("sha256").update(description).digest("hex")) {
    return undefined;
  }
  const request = requestOf(description);
  if (!request) {
    return undefined;
  }
  const { msats, paymentHash } = invoice;
  const people = tagValues(request, "p");
  const [to] = people;
  const [amount = String(msats)] = tagValues(request, "amount");
  const sameSubject = ["e", "a"].every((name) =>
    tagValues(receipt, name).every((value) => tagValues(request, name).includes(value)),
  );
  return people.length === 1 && isLowerHex(to, 32) && amount === String(msats) && sameSubject
    ? { request, to, msats, paymentHash }
    : undefined;
});
