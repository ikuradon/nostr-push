import { describe, expect, it } from "vitest";
import { samplePayloads } from "../src/fixtures/index.ts";
import {
  notificationKey,
  payloadSchema,
  payloadType,
  validate,
  wakePayload,
} from "../src/index.ts";

describe("payload type order", () => {
  it("classifies the samples", () => {
    expect(payloadType(samplePayloads.event)).toBe("event");
    expect(payloadType(samplePayloads.dm)).toBe("event");
    expect(payloadType(samplePayloads.wake)).toBe("wake");
    expect(payloadType(samplePayloads.activation)).toBe("activation");
    expect(payloadType(samplePayloads.expiring)).toBe("expiring");
    expect(payloadType(samplePayloads.test)).toBe("test");
  });

  it("applies the NIP's precedence", () => {
    const base = { v: 1, to: "a".repeat(64), sub: "s" };
    expect(payloadType({ ...base, activation: "x", expiring: 1, wake: true })).toBe("activation");
    expect(payloadType({ ...base, expiring: 1, wake: true })).toBe("expiring");
    expect(payloadType({ ...base, wake: true, category: "test" })).toBe("wake");
    expect(payloadType({ ...base, category: "test", id: "a".repeat(64) })).toBe("test");
  });

  it("falls back to generic", () => {
    const base = { v: 1, to: "a".repeat(64), sub: "s" };
    expect(payloadType({ ...base, category: "reply", kind: 1 })).toBe("generic");
    expect(payloadType({ ...base, v: 2, id: "a".repeat(64) })).toBe("generic");
    expect(payloadType("nope")).toBe("generic");
  });

  it("builds wake payloads and notification keys", () => {
    expect(wakePayload("t", "s")).toEqual({ v: 1, to: "t", sub: "s", wake: true });
    expect(wakePayload("t", "s", 3).count).toBe(3);
    expect(notificationKey(samplePayloads.event)).toBe(`event:${"d".repeat(64)}`);
    expect(notificationKey(samplePayloads.expiring)).toBe("expiring");
  });

  it("validates against the payload schema", () => {
    for (const p of Object.values(samplePayloads)) {
      expect(validate(payloadSchema, p).ok).toBe(true);
    }
    expect(validate(payloadSchema, { v: 1, to: "x", sub: "s" }).ok).toBe(false);
  });
});
