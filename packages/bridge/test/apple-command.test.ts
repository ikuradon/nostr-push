/** The made-up Apple as somebody starts it on their machine, with a bridge set up as it says. */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { type RunningBridge, runBridge } from "../src/run.ts";
import { parseAnswer } from "./support/apple.ts";
import { call, DEVICE_TOKEN, type Issued, push } from "./support/bridge.ts";

const COMMAND = fileURLToPath(new URL("commands/apple.ts", import.meta.url));

let folder: string;
let apple: ChildProcess;
let lines: string[];
let bridge: RunningBridge | undefined;

/** Starts the command and returns the settings it prints. */
const start = async (): Promise<Record<string, string>> => {
  lines = [];
  apple = spawn(
    process.execPath,
    ["--conditions=@nostr-push/source", COMMAND, "--port", "0", "--folder", folder],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  createInterface({ input: apple.stdout as NodeJS.ReadableStream }).on("line", (l) =>
    lines.push(l),
  );
  await expect.poll(() => lines.at(-1), { timeout: 10000 }).toMatch(/silence, cut/);
  return Object.fromEntries(
    lines.filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)),
  );
};

const stop = async () => {
  if (apple.exitCode === null && apple.signalCode === null) {
    apple.kill();
    await new Promise((r) => apple.once("exit", r));
  }
};

const pushes = () =>
  lines
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as { payload: { np_challenge?: string } });

describe("the command", () => {
  beforeEach(() => {
    folder = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "made-up-apple-"));
  });
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    await stop();
    rmSync(folder, { recursive: true, force: true });
  });

  it("gives a bridge its settings, shows what came, and answers what it is told", async () => {
    const settings = await start();
    const config = loadConfig({
      BRIDGE_ORIGIN: "https://bridge.example.org",
      BRIDGE_SECRET_KEY: "11".repeat(32),
      LISTEN_HOST: "127.0.0.1",
      PORT: "0",
      DB_PATH: ":memory:",
      ...settings,
    });
    bridge = await runBridge(config, () => {});
    const at = { base: `http://127.0.0.1:${bridge.port}` };
    const vapid = await generateVapidKeys();
    const { handle, handle_secret, endpoint } = (
      await call(at, "POST", "/v1/handles", {
        environment: "sandbox",
        device_token: DEVICE_TOKEN,
        vapid_public_key: vapid.publicKey,
      })
    ).body as Issued;
    await expect.poll(pushes).toHaveLength(1);
    const [asked] = pushes();
    expect(asked).toMatchObject({ push: "background", device_token: DEVICE_TOKEN });
    const verified = await call(
      at,
      "POST",
      `/v1/handles/${handle}/verify`,
      { code: asked?.payload.np_challenge },
      { authorization: `Bearer ${handle_secret}` },
    );
    expect(verified.status).toBe(200);

    expect((await push(at, endpoint, { vapid })).status).toBe(201);
    await expect.poll(pushes).toHaveLength(2);
    expect(pushes()[1]).toMatchObject({ push: "alert", payload: { wp: expect.any(String) } });

    apple.stdin?.write("hello\n410 Unregistered\n");
    await expect.poll(() => lines.at(-1)).toMatch(/the answer to push 1 from now: 410/);
    expect(lines.at(-2)).toMatch(/not understood/);
    expect((await push(at, endpoint, { vapid })).status).toBe(410);

    // A bridge that is set up already goes on after a restart: the key is the same.
    await stop();
    const { APNS_SANDBOX_URL, APNS_PRODUCTION_URL, ...kept } = settings;
    expect(await start()).toMatchObject(kept);
  });
});

it.each([
  ["silence", "silence"],
  [" cut ", "cut"],
  ["503", { status: 503 }],
  ["429 TooManyRequests 40", { status: 429, reason: "TooManyRequests", retryAfter: 40 }],
  ["410 Unregistered 12", { status: 410, reason: "Unregistered", timestamp: 12 }],
  ["410 Unregistered", { status: 410, reason: "Unregistered", timestamp: expect.any(Number) }],
  ["gone", undefined],
  ["1410", undefined],
])("reads the answer %j", (line, answer) => {
  expect(parseAnswer(line)).toEqual(answer);
});
