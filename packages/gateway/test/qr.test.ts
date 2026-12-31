/** The QR codes of the setup page. */
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { qrCode, qrText } from "../src/qr.ts";

const print = (text: string): string =>
  createHash("sha256")
    .update((qrCode(text) ?? []).map((row) => row.map(Number).join("")).join("\n"))
    .digest("hex")
    .slice(0, 16);

it("are still the ones that a reader has read, short and long", () => {
  // Each was read back with Apple's reader when this was written, as codes of all versions were.
  const long = `nostrconnect://${"ab".repeat(32)}?relay=wss%3A%2F%2Frelay.example.com&secret=${"0f".repeat(16)}`;
  expect([print("https://push.example.com"), print(long), print(long.repeat(6))]).toEqual([
    "40738d774bcb510f",
    "49ce560444dedf57",
    "530b10d621a91b0c",
  ]);
  expect(qrCode("https://push.example.com")).toHaveLength(25);
  expect(qrText("https://push.example.com")).toHaveLength(17);
  // Then the page has the address as text alone.
  expect(qrCode("x".repeat(998))).toBeUndefined();
});
