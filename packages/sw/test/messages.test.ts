import { describe, expect, it } from "vitest";
import * as root from "../src/index.ts";
import {
  isNostrPushMessage,
  MESSAGE_CLICK,
  MESSAGE_ENDPOINT_CHANGED,
  MESSAGE_PREFIX,
  MESSAGE_SYNC,
} from "../src/messages.ts";

describe("worker messages", () => {
  it("keeps the wire values", () => {
    expect(MESSAGE_PREFIX).toBe("nostr-push:");
    expect(MESSAGE_SYNC).toBe("nostr-push:sync");
    expect(MESSAGE_CLICK).toBe("nostr-push:click");
    expect(MESSAGE_ENDPOINT_CHANGED).toBe("nostr-push:endpoint-changed");
  });

  it("exports them from the package root too", () => {
    expect(root).toMatchObject({
      MESSAGE_PREFIX,
      MESSAGE_SYNC,
      MESSAGE_CLICK,
      MESSAGE_ENDPOINT_CHANGED,
      isNostrPushMessage,
    });
  });

  it("recognises the worker's messages", () => {
    for (const type of [MESSAGE_SYNC, MESSAGE_CLICK, MESSAGE_ENDPOINT_CHANGED]) {
      expect(isNostrPushMessage({ type })).toBe(true);
    }
  });

  it.each([
    undefined,
    null,
    "nostr-push:click",
    42,
    {},
    { type: 1 },
    { type: "share-target" },
    { type: "x-nostr-push:click" },
  ])("rejects %j", (data) => {
    expect(isNostrPushMessage(data)).toBe(false);
  });
});
