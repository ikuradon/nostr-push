import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8Encode } from "./encoding.ts";

export const sha256 = (data: Uint8Array | string): Uint8Array =>
  nobleSha256(typeof data === "string" ? utf8Encode(data) : data);

export const sha256Hex = (data: Uint8Array | string): string => bytesToHex(sha256(data));
