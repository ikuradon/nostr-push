import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  sampleCreateBody,
  sampleDiagnostics,
  sampleEntry,
  sampleMetadata,
  samplePayloads,
  sampleSettings,
} from "../src/fixtures/index.ts";
import { type JsonSchema, schemas, validate } from "../src/index.ts";

const ajv = new Ajv2020({ strict: false, allErrors: true });

/** Cross-check: our validator and Ajv must agree on every case. */
const agree = (schema: JsonSchema, value: unknown): boolean => {
  const ours = validate(schema, value).ok;
  const theirs = ajv.validate(schema, value);
  expect(ours, JSON.stringify(ajv.errors)).toBe(theirs);
  return ours;
};

const cases: [keyof typeof schemas, unknown, boolean][] = [
  ["create", sampleCreateBody(), true],
  ["create", { endpoint: "https://x.example/" }, false],
  ["create", { ...sampleCreateBody(), create_id: "short" }, false],
  ["create", { ...sampleCreateBody(), keys: { p256dh: "a+b", auth: "x" } }, false],
  ["create", { ...sampleCreateBody(), unknown_field: 1 }, true],
  ["change", { generation: 2, label: null, private_mutes: null }, true],
  ["change", { label: "x" }, false],
  ["change", { generation: 0 }, false],
  ["lists", { lists: [sampleCreateBody().lists?.[0]] }, true],
  ["lists", { lists: [{ id: "x" }] }, false],
  ["renew", {}, true],
  ["renew", { expires_at: 1767225600 }, true],
  ["renew", { expires_at: "soon" }, false],
  [
    "replaceEndpoint",
    { endpoint: "https://x/", keys: { p256dh: "AA", auth: "AA" }, vapid_public_key: "AA" },
    true,
  ],
  ["activate", { code: "abc" }, true],
  ["activate", {}, false],
  ["suppress", { ids: ["a".repeat(64)] }, true],
  ["suppress", { ids: ["A".repeat(64)] }, false],
  ["authors", { authors: ["a".repeat(64)], replies: true }, true],
  ["authors", { authors: ["A".repeat(64)] }, false],
  ["authors", { authors: [], reposts: 1 }, false],
  ["authors", {}, false],
  ["settings", sampleSettings, true],
  ["settings", { ...sampleSettings, author_count: 3 }, true],
  ["settings", { ...sampleSettings, token: "t".repeat(43) }, true],
  ["settings", { ...sampleSettings, status: "weird" }, false],
  ["entry", sampleEntry, true],
  ["entry", { ...sampleEntry, last_delivery_at: "never" }, false],
  ["listResponse", { subscriptions: [sampleEntry] }, true],
  ["listResponse", { subscriptions: [{}] }, false],
  ["diagnostics", sampleDiagnostics, true],
  ["diagnostics", { ...sampleDiagnostics, gap: { from: 1 } }, false],
  ["metadata", sampleMetadata, true],
  ["metadata", { ...sampleMetadata, access: "maybe" }, false],
  ["error", { error: "generation", message: "stale", generation: 3 }, true],
  ["error", { message: "x" }, false],
  ["bridgeKeyDocument", { pubkeys: ["a".repeat(64)] }, true],
  ["bridgeKeyDocument", { pubkeys: ["xyz"] }, false],
  ["payload", samplePayloads.event, true],
];

describe("JSON schemas", () => {
  cases.forEach(([name, value, expected], i) => {
    it(`${name} #${i} -> ${expected}`, () => {
      expect(agree(schemas[name], value)).toBe(expected);
    });
  });

  it("every schema compiles with Ajv (valid JSON Schema 2020-12)", () => {
    for (const s of Object.values(schemas)) {
      expect(() => ajv.compile(s)).not.toThrow();
    }
  });
});
