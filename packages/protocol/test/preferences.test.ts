import { describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/index.ts";
import {
  checkPreferences,
  fillPreferences,
  fillRelays,
  fromFor,
  matchPushOrigin,
  offeredRelays,
  sameEndpointOrigin,
  unsupportedSources,
} from "../src/index.ts";

const adv = sampleMetadata.preferences;
const limits = sampleMetadata.limits;

describe("preference defaults", () => {
  it("fills defaults", () => {
    expect(fillPreferences(undefined, adv)).toEqual({
      categories: ["reply", "mention", "repost", "reaction"],
      from: "all",
      mutes: {},
      public_mute_list: true,
    });
    expect(fillRelays(undefined)).toEqual({
      attached: true,
      nip65_read: false,
      dm_relays: false,
      extra: [],
      fallback: false,
      nip9a: [],
    });
    expect(fromFor({ from: { reaction: "follows" } }, "reaction")).toBe("follows");
    expect(fromFor({ from: { reaction: "follows" } }, "reply")).toBe("all");
  });

  it("checks advertised vocabulary and limits", () => {
    expect(checkPreferences({ categories: ["zap"] }, undefined, adv, limits)?.error).toBe(
      "preference",
    );
    expect(checkPreferences({ from: "followers" }, undefined, adv, limits)?.error).toBe(
      "preference",
    );
    expect(checkPreferences({ mutes: { words: ["x"] } }, undefined, adv, limits)?.error).toBe(
      "preference",
    );
    expect(
      checkPreferences(
        { mutes: { pubkeys: Array(2001).fill("a".repeat(64)) } },
        undefined,
        adv,
        limits,
      )?.error,
    ).toBe("too_many");
    expect(
      checkPreferences(undefined, { extra: Array(6).fill("wss://r.example/") }, adv, limits)?.error,
    ).toBe("too_many");
    expect(
      checkPreferences(
        { categories: ["dm", "reply"], from: { reply: "follows" } },
        {},
        adv,
        limits,
      ),
    ).toBeUndefined();
  });

  it("reports and strips unsupported sources", () => {
    const u = unsupportedSources(
      { attached: true, dm_relays: true, nip9a: [{ url: "wss://r.example/", d: "x" }] },
      sampleMetadata,
    );
    expect(u).toEqual(["dm_relays", "nip9a"]);
    const r = offeredRelays(
      fillRelays({ dm_relays: true, nip9a: [{ url: "wss://r/", d: "x" }] }),
      u,
    );
    expect(r.dm_relays).toBe(false);
    expect(r.nip9a).toEqual([]);
  });
});

describe("push origins", () => {
  const origins = [
    { origin: "https://*.push.apple.com" },
    { origin: "https://*.apple.com" },
    { origin: "https://bridge.example.org", proof: true },
    { origin: "https://*.notify.windows.com" },
  ];
  it("matches wildcard suffixes on the default port only", () => {
    expect(matchPushOrigin("https://web.push.apple.com/x", origins)?.origin).toBe(
      "https://*.push.apple.com",
    );
    expect(matchPushOrigin("https://api.apple.com/x", origins)?.origin).toBe("https://*.apple.com");
    expect(matchPushOrigin("https://web.push.apple.com:8443/x", origins)).toBeUndefined();
    expect(matchPushOrigin("https://push.apple.com/x", origins)?.origin).toBe(
      "https://*.apple.com",
    );
    expect(matchPushOrigin("https://bridge.example.org/v1/x", origins)?.proof).toBe(true);
    expect(matchPushOrigin("https://evil.example/", origins)).toBeUndefined();
  });
  it("treats one wildcard entry as same origin", () => {
    expect(
      sameEndpointOrigin(
        "https://db5.notify.windows.com/a",
        "https://am3.notify.windows.com/b",
        origins,
      ),
    ).toBe(true);
    expect(sameEndpointOrigin("https://a.example/x", "https://a.example/y")).toBe(true);
    expect(sameEndpointOrigin("https://a.example/x", "https://b.example/y", origins)).toBe(false);
  });
});
