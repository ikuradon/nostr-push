/** Push payload helpers (NIP-WP "Payload"). Dependency-free: usable in a Service Worker. */
import { TEST_CATEGORY } from "./constants.ts";
import type {
  ActivationPayload,
  EventPayload,
  ExpiringPayload,
  Payload,
  TestPayload,
  WakePayload,
} from "./types.ts";

export const PAYLOAD_VERSION = 1;

export type PayloadType = "activation" | "expiring" | "wake" | "test" | "event" | "generic";

const HEX32 = /^[0-9a-f]{64}$/;

/**
 * The type of a decrypted payload in the NIP's order: `activation` present; `expiring`
 * present; `wake` true; `category` is `test`; otherwise an event notification, which must
 * carry `id`. Unknown `v`, a missing `to`/`sub` or an event without `id` is `generic`.
 */
export const payloadType = (p: unknown): PayloadType => {
  if (typeof p !== "object" || p === null) {
    return "generic";
  }
  const o = p as Record<string, unknown>;
  if (o.v !== PAYLOAD_VERSION || typeof o.to !== "string" || typeof o.sub !== "string") {
    return "generic";
  }
  if (o.activation !== undefined) {
    return typeof o.activation === "string" ? "activation" : "generic";
  }
  if (o.expiring !== undefined) {
    return typeof o.expiring === "number" ? "expiring" : "generic";
  }
  if (o.wake === true) {
    return "wake";
  }
  if (o.category === TEST_CATEGORY) {
    return "test";
  }
  return typeof o.id === "string" && HEX32.test(o.id) ? "event" : "generic";
};

export const wakePayload = (to: string, sub: string, count?: number): WakePayload =>
  count !== undefined && count > 0
    ? { v: PAYLOAD_VERSION, to, sub, wake: true, count }
    : { v: PAYLOAD_VERSION, to, sub, wake: true };

export const activationPayload = (to: string, sub: string, code: string): ActivationPayload => ({
  v: PAYLOAD_VERSION,
  to,
  sub,
  activation: code,
});

export const expiringPayload = (to: string, sub: string, expiresAt: number): ExpiringPayload => ({
  v: PAYLOAD_VERSION,
  to,
  sub,
  expiring: expiresAt,
});

export const testPayload = (to: string, sub: string): TestPayload => ({
  v: PAYLOAD_VERSION,
  to,
  sub,
  category: TEST_CATEGORY,
});

export const isEventPayload = (p: Payload): p is EventPayload => payloadType(p) === "event";

/** The part of the OS notification tag that identifies the notification within (gateway, sub, to). */
export const notificationKey = (p: unknown): string => {
  const t = payloadType(p);
  return t === "event" ? `event:${(p as EventPayload).id}` : t;
};
