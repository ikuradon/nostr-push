import { describe, expect, it } from "vitest";
import { gatewayOrigin, normalizeRelayUrl, sameRelay } from "../src/index.ts";

describe("normalizeRelayUrl", () => {
  const cases: [string, string][] = [
    ["wss://relay.example.com", "wss://relay.example.com/"],
    ["WSS://Relay.Example.COM", "wss://relay.example.com/"],
    ["wss://relay.example.com:443", "wss://relay.example.com/"],
    ["ws://relay.example.com:80/", "ws://relay.example.com/"],
    ["wss://relay.example.com:4443", "wss://relay.example.com:4443/"],
    ["wss://relay.example.com/Path/Sub", "wss://relay.example.com/Path/Sub"],
    ["wss://relay.example.com/path/", "wss://relay.example.com/path/"],
    ["wss://relay.example.com?x=1", "wss://relay.example.com/?x=1"],
    ["wss://relay.example.com/a%2fb?Q=A%20B", "wss://relay.example.com/a%2fb?Q=A%20B"],
    ["wss://relay.example.com/#frag", "wss://relay.example.com/"],
    ["wss://bücher.example/", "wss://xn--bcher-kva.example/"],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      expect(normalizeRelayUrl(input)).toBe(expected);
    });
  }

  it("rejects non-relay URLs", () => {
    expect(() => normalizeRelayUrl("https://relay.example.com/")).toThrow();
    expect(() => normalizeRelayUrl("wss://user@relay.example.com/")).toThrow();
    expect(() => normalizeRelayUrl("relay.example.com")).toThrow();
    expect(() => normalizeRelayUrl("wss://relay.example.com/a\nb")).toThrow();
    expect(() => normalizeRelayUrl("wss://relay.example.com/a b")).toThrow();
    expect(() => normalizeRelayUrl("wss://relay.example.com/\u0000")).toThrow();
  });

  it("compares normalised", () => {
    expect(sameRelay("wss://RELAY.example.com:443", "wss://relay.example.com/")).toBe(true);
    expect(sameRelay("wss://relay.example.com/a", "wss://relay.example.com/A")).toBe(false);
  });
});

describe("gatewayOrigin", () => {
  it("reduces a URL to its origin", () => {
    expect(gatewayOrigin("https://push.example.com/v1/whatever?x")).toBe(
      "https://push.example.com",
    );
    expect(gatewayOrigin("push.example.com")).toBe("https://push.example.com");
  });
  it("refuses plain http except loopback", () => {
    expect(() => gatewayOrigin("http://push.example.com")).toThrow();
    expect(gatewayOrigin("http://127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080");
  });
});
