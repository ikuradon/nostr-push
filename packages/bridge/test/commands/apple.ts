#!/usr/bin/env node
/**
 * The made-up Apple as a command, for whoever builds an app or tries a bridge without a key of
 * Apple's. It prints the settings a bridge needs to push here, then a line of JSON for each push,
 * and takes answers to give on its standard input. Its key stays the same from start to start.
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { appleKey, MadeUpApple, parseAnswer, type Received } from "../support/apple.ts";

const TEAM_ID = "MADEUPTEAM";
const KEY_ID = "MADEUPKEY0";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "8082" },
    topic: { type: "string", default: "com.example.app" },
    folder: {
      type: "string",
      default: fileURLToPath(new URL("../../.tmp/apple", import.meta.url)),
    },
  },
});

const say = (line: string) => process.stdout.write(`${line}\n`);

const keyFile = (): string => {
  const folder = resolve(values.folder);
  const path = join(folder, `AuthKey_${KEY_ID}.p8`);
  if (!existsSync(path)) {
    mkdirSync(folder, { recursive: true });
    const pem = appleKey(KEY_ID).key.export({ format: "pem", type: "pkcs8" });
    writeFileSync(path, pem, { mode: 0o600 });
  }
  return path;
};

const parsed = (payload: string): unknown => {
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
};

const show = ({ deviceToken, headers, payload, answered }: Received) =>
  say(
    JSON.stringify({
      push: headers["apns-push-type"],
      device_token: deviceToken,
      priority: headers["apns-priority"],
      expiration: headers["apns-expiration"],
      answered,
      payload: parsed(payload),
    }),
  );

const path = keyFile();
const apple = new MadeUpApple({
  teamId: TEAM_ID,
  topic: values.topic,
  keys: [{ keyId: KEY_ID, publicKey: createPublicKey(createPrivateKey(readFileSync(path))) }],
  onPush: show,
});
await apple.start(Number(values.port));

// Both environments lead here, so that nothing goes to Apple whatever the app asks for.
say(`# A made-up Apple. Settings for the bridge:
APNS_TEAM_ID=${TEAM_ID}
APNS_KEY_ID=${KEY_ID}
APNS_PRIVATE_KEY_PATH=${path}
APNS_TOPIC=${values.topic}
APNS_SANDBOX_URL=${apple.url}
APNS_PRODUCTION_URL=${apple.url}
# Each push is a line of JSON below. It is answered with 200, unless you type another answer for
# the next one: 410 Unregistered, 400 BadDeviceToken, 403 InvalidProviderToken,
# 429 TooManyRequests 40 (seconds to wait), 500 InternalServerError, silence, cut.`);

for await (const line of createInterface({ input: process.stdin })) {
  const answer = parseAnswer(line);
  if (answer) {
    apple.answers.push(answer);
    say(`# the answer to push ${apple.answers.length} from now: ${line.trim()}`);
  } else if (line.trim() !== "") {
    say("# not understood: a status with a reason, silence, or cut");
  }
}
