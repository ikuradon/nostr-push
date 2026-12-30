/** What whoever runs a bridge asks it: whether it can work, and what it has done. */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateVapidKeys } from "@nostr-push/protocol/webpush";
import { afterEach, describe, expect, it } from "vitest";
import { APPLE, type Ctx, call, KEY, push, setup } from "./support/bridge.ts";
import { createWorld, Phone, type World } from "./support/world.ts";

it("the program keeps its database to itself, and ends when it is told to", async () => {
  const folder = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bridge-run-"));
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const program = spawn(process.execPath, ["--conditions=@nostr-push/source", main], {
    env: {
      BRIDGE_ORIGIN: "https://bridge.example.org",
      BRIDGE_SECRET_KEY: "11".repeat(32),
      LISTEN_HOST: "127.0.0.1",
      PORT: "0",
      DB_PATH: join(folder, "bridge.sqlite"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    let log = "";
    program.stderr.on("data", (text) => {
      log += text;
    });
    await expect.poll(() => log, { timeout: 10000 }).toContain('"msg":"listening"');
    const files = readdirSync(folder);
    expect(files).toContain("bridge.sqlite-wal");
    for (const name of files) {
      expect(statSync(join(folder, name)).mode & 0o077, name).toBe(0);
    }
    program.kill("SIGTERM");
    await expect.poll(() => program.exitCode, { timeout: 10000 }).toBe(0);
  } finally {
    program.kill("SIGKILL");
    rmSync(folder, { recursive: true, force: true });
  }
});

describe("/healthz", () => {
  let ctx: Ctx;
  afterEach(async () => {
    await ctx.close();
  });
  const health = async () => {
    const { status, body } = await call(ctx, "GET", "/healthz");
    return { status, body };
  };

  it("names the environments with a key, and fails without any", async () => {
    ctx = await setup({ apns: { ...APPLE, keys: { sandbox: KEY } } });
    expect(await health()).toEqual({
      status: 200,
      body: { ok: true, database: true, keys: { production: false, sandbox: true } },
    });
    await ctx.close();
    ctx = await setup({ apns: undefined });
    expect(await health()).toMatchObject({ status: 503, body: { ok: false, database: true } });
  });

  it("fails when the table cannot be written", async () => {
    ctx = await setup();
    ctx.store.db.exec("PRAGMA query_only = ON");
    expect(await health()).toMatchObject({ status: 503, body: { ok: false, database: false } });
    ctx.store.db.exec("PRAGMA query_only = OFF");
    expect(await health()).toMatchObject({ status: 200 });
  });
});

describe("/metrics", () => {
  let world: World;
  afterEach(async () => {
    await world.close();
  });

  it("count requests by route, Apple's answers by reason, and handles by state", async () => {
    world = await createWorld();
    const vapid = await generateVapidKeys();
    const phone = new Phone(world);
    await phone.register(vapid.publicKey);
    await push(world, phone.issued.endpoint, { vapid });
    world.apple.production.answers.push({ status: 403, reason: "InvalidProviderToken" }, "cut");
    await push(world, phone.issued.endpoint, { vapid });
    await push(world, phone.issued.endpoint, { vapid });
    await call(world, "PATCH", "/v1/handles/x/y");

    const res = await fetch(`${world.base}/metrics`);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain; version=0.0.4/);
    const lines = (await res.text()).split("\n");
    const http = "nostr_push_bridge_http_requests_total";
    const apns = "nostr_push_bridge_apns_answers_total";
    const deliveries = 'route="/v1/apns/:environment/:handle",method="POST"';
    for (const line of [
      `${http}{route="/v1/handles",method="POST",status="201"} 1`,
      `${http}{route="/v1/handles/:handle/verify",method="POST",status="200"} 1`,
      `${http}{${deliveries},status="201"} 1`,
      `${http}{${deliveries},status="502"} 1`,
      `${http}{${deliveries},status="503"} 1`,
      `${http}{route="unmatched",method="other",status="404"} 1`,
      `${apns}{env="production",push="background",status="200",reason=""} 1`,
      `${apns}{env="production",push="alert",status="200",reason=""} 1`,
      `${apns}{env="production",push="alert",status="403",reason="InvalidProviderToken"} 1`,
      `${apns}{env="production",push="alert",status="none",reason=""} 1`,
      'nostr_push_bridge_handles{env="production",state="confirmed"} 1',
    ]) {
      expect(lines).toContain(line);
    }

    await phone.request("DELETE", "");
    expect(await (await fetch(`${world.base}/metrics`)).text()).toContain(
      'nostr_push_bridge_handles{env="production",state="over"} 1',
    );
  });

  it("need the token that is set", async () => {
    const metricsToken = "a-token-for-the-metrics";
    world = await createWorld({ metricsToken });
    const status = async (authorization: string) =>
      (await fetch(`${world.base}/metrics`, { headers: { authorization } })).status;
    expect(await status("")).toBe(401);
    expect(await status("Bearer something-else")).toBe(401);
    expect(await status(`Bearer ${metricsToken}`)).toBe(200);
  });
});
