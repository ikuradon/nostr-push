import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

const pem = (curve = "prime256v1") =>
  generateKeyPairSync("ec", { namedCurve: curve })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();

const base = {
  BRIDGE_ORIGIN: "https://bridge.example.org",
  BRIDGE_SECRET_KEY: "11".repeat(32),
  APNS_TEAM_ID: "TEAMID0000",
  APNS_TOPIC: "com.example.app",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bridge-config-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (name: string, content = pem(), mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
};

const keyIds = (env: Record<string, string>) => {
  const keys = loadConfig({ ...base, ...env }).apns?.keys;
  return { production: keys?.production?.keyId, sandbox: keys?.sandbox?.keyId };
};

it("starts with the published limits, without a password, and refuses a limit of nothing", () => {
  expect(loadConfig(base)).toMatchObject({
    appAuthToken: "",
    trustProxy: false,
    limits: {
      handlesPerAddressHour: 20,
      handlesPerDevice: 10,
      codesPerDeviceHour: 3,
      codesPerMinute: 60,
    },
  });
  expect(loadConfig({ ...base, LIMIT_HANDLES_PER_DEVICE: "4" }).limits.handlesPerDevice).toBe(4);
  expect(() => loadConfig({ ...base, LIMIT_CODES_PER_MINUTE: "0" })).toThrow(
    "LIMIT_CODES_PER_MINUTE must be at least 1",
  );
});

it("refuses a password for the metrics that can be guessed", () => {
  expect(loadConfig(base).metricsToken).toBe("");
  expect(() => loadConfig({ ...base, METRICS_TOKEN: "short" })).toThrow(/at least 16/);
});

describe("the words iOS shows when the extension does not run", () => {
  it("come from the settings; each is its own key unless it is given one", () => {
    expect(loadConfig(base).alert).toEqual({
      title: "Nostr",
      titleKey: "Nostr",
      body: "New notification",
      bodyKey: "New notification",
    });
    const alert = { ALERT_TITLE: "Example", ALERT_BODY: "Something came", ALERT_BODY_KEY: "push" };
    expect(loadConfig({ ...base, ...alert }).alert).toEqual({
      title: "Example",
      titleKey: "Example",
      body: "Something came",
      bodyKey: "push",
    });
  });

  it("leave room for a push of the usual size", () => {
    const load = (n: number) => () => loadConfig({ ...base, ALERT_BODY: "x".repeat(n) });
    expect(load(250)).not.toThrow();
    expect(load(350)).toThrow(/too long/);
  });
});

describe("Apple's keys", () => {
  it("takes one for each environment, one for both, or one that fills in for the other", () => {
    const own = {
      APNS_SANDBOX_KEY_ID: "SANDBOX000",
      APNS_SANDBOX_KEY_PATH: file("sandbox.p8"),
    };
    const both = { APNS_KEY_ID: "BOTH000000", APNS_PRIVATE_KEY_PATH: file("both.p8") };
    expect(keyIds(own)).toEqual({ production: undefined, sandbox: "SANDBOX000" });
    expect(keyIds(both)).toEqual({ production: "BOTH000000", sandbox: "BOTH000000" });
    expect(keyIds({ ...own, ...both })).toEqual({
      production: "BOTH000000",
      sandbox: "SANDBOX000",
    });
    expect(loadConfig(base).apns).toBeUndefined();
  });

  it("refuses half a setting, a file everybody can read and a file that is no such key", () => {
    const load = (path: string) => () =>
      keyIds({ APNS_PRODUCTION_KEY_ID: "PRODUCTION", APNS_PRODUCTION_KEY_PATH: path });
    expect(load("")).toThrow("APNS_PRODUCTION_KEY_PATH is required");
    expect(load(file("open.p8", pem(), 0o644))).toThrow(/APNS_PRODUCTION_KEY_PATH: every user/);
    expect(load(file("curve.p8", pem("secp256k1")))).toThrow(/not an APNs auth key/);
    const broken = file("broken.p8", pem().replace(/[A-Z]{3}/g, "x"));
    expect(load(broken)).toThrow(/not an APNs auth key/);
    expect(load(file("group.p8", pem(), 0o640))).not.toThrow();
  });

  it("does not show a key when the settings are printed", () => {
    const text = pem();
    const path = file("both.p8", text);
    const config = loadConfig({ ...base, APNS_KEY_ID: "BOTH000000", APNS_PRIVATE_KEY_PATH: path });
    expect(JSON.stringify(config.apns)).not.toContain(text.split("\n")[1]);
  });
});
