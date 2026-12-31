/** The files of examples/personal: with what their reader fills in, each starts a gateway for one person. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { nip19 } from "nostr-tools";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { withOwnKeys } from "../src/instance-keys.ts";
import { pk } from "./support/person.ts";

type Env = Record<string, string | undefined>;

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
/** The settings a file gives, each with its name in the first group and its value in the second. */
const settings = (text: string, line: RegExp): Env =>
  Object.fromEntries([...text.matchAll(line)].map(([, name, value]) => [name, value]));
const OWNER = nip19.npubEncode(pk);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nostr-push-examples-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The first start, with an empty volume. */
const started = (env: Env) =>
  loadConfig(withOwnKeys({ ...env, DB_PATH: join(dir, "gateway.sqlite") }));

it("compose.yml, with three lines in .env", () => {
  const filled: Env = { ...parseEnv(read("examples/personal/.env.example")), OWNER };
  expect(Object.keys(filled).sort()).toEqual(["CONTACT", "DOMAIN", "OWNER", "SIGNER_RELAYS"]);
  const [, gateway = ""] = read("examples/personal/compose.yml").split(/ {4}environment:\n/);
  const given = settings(gateway, /^ {6}([A-Z_]+): "?(.*?)"?$/gm);
  for (const [name, value = ""] of Object.entries(given)) {
    given[name] = value.replace(/\$\{(\w+)[^}]*\}/g, (_, from: string) => filled[from] ?? "");
  }
  expect(started(given)).toMatchObject({
    owner: pk,
    origin: "https://push.example.com",
    operatorContact: "mailto:you@example.com",
    signerRelays: [],
    trustProxy: true,
  });
});

it("fly.toml, with the name of the app and two values", () => {
  const given = settings(read("examples/personal/fly.toml"), /^ {2}([A-Z_]+) = "(.*)"$/gm);
  expect(started({ ...given, OWNER, FLY_APP_NAME: "mine" })).toMatchObject({
    owner: pk,
    origin: "https://mine.fly.dev",
    trustProxy: "fly-client-ip",
  });
});

it("render.yaml, with the two values it asks for", () => {
  const text = read("../../render.yaml");
  const asked = [...text.matchAll(/- key: (\w+)\n +sync: false/g)].map(([, name]) => name);
  expect(asked).toEqual(["OWNER", "OPERATOR_CONTACT"]);
  const given = settings(text, /- key: (\w+)\n +value: "?(.*?)"?$/gm);
  const answers = { OWNER, OPERATOR_CONTACT: "mailto:you@example.com" };
  const made = { ...given, ...answers, RENDER_EXTERNAL_URL: "https://mine.example.com" };
  expect(started(made)).toMatchObject({
    owner: pk,
    origin: "https://mine.example.com",
    trustProxy: "cf-connecting-ip",
  });
});
