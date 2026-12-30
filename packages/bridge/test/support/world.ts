/** A bridge as an operator runs it, with a made-up Apple behind it and phones in front. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { type BridgeConfig, DEFAULT_LIMITS, makeConfig } from "../../src/config.ts";
import { runBridge } from "../../src/run.ts";
import type { ApnsEnvironment } from "../../src/store.ts";
import { appleKey, MadeUpApple } from "./apple.ts";
import { APPLE, call, type Issued } from "./bridge.ts";

const freePort = async (): Promise<number> => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

let phones = 0;

/** What the app on a phone does: it asks for a handle and sends back the code Apple brings. */
export class Phone {
  readonly #world: World;
  readonly environment: ApnsEnvironment;
  deviceToken: string;
  issued: Issued = { handle: "", handle_secret: "", endpoint: "", vapid_public_key: "" };

  constructor(world: World, environment: ApnsEnvironment = "production") {
    this.#world = world;
    this.environment = environment;
    this.deviceToken = Phone.newDeviceToken();
  }

  static newDeviceToken(): string {
    return (++phones).toString(16).padStart(64, "0");
  }

  request(method: string, path: string, body?: unknown) {
    return call(this.#world, method, `/v1/handles/${this.issued.handle}${path}`, body, {
      authorization: `Bearer ${this.issued.handle_secret}`,
    });
  }

  /** The code of the last background push that reached this phone. */
  code(): string {
    const last = this.#world.apple[this.environment]
      .delivered("background")
      .findLast((r) => r.deviceToken === this.deviceToken);
    return (JSON.parse(last?.payload ?? "{}") as { np_challenge: string }).np_challenge;
  }

  /** The alerts that reached this phone. */
  alerts() {
    return this.#world.apple[this.environment]
      .delivered("alert")
      .filter((r) => r.deviceToken === this.deviceToken);
  }

  async register(vapidPublicKey: string, proofFor: Record<string, string> = {}) {
    const r = await call(this.#world, "POST", "/v1/handles", {
      environment: this.environment,
      device_token: this.deviceToken,
      vapid_public_key: vapidPublicKey,
    });
    if (r.status !== 201) {
      throw new Error(`registration failed: ${r.status} ${JSON.stringify(r.body)}`);
    }
    this.issued = r.body as Issued;
    return this.confirm(proofFor);
  }

  async confirm(proofFor: Record<string, string> = {}) {
    const r = await this.request("POST", "/verify", { code: this.code(), ...proofFor });
    if (r.status !== 200) {
      throw new Error(`the code was refused: ${r.status} ${JSON.stringify(r.body)}`);
    }
    return (r.body as { bridge_proof?: Issued["bridge_proof"] }).bridge_proof;
  }
}

export interface World {
  /** The bridge's origin. */
  base: string;
  apple: Record<ApnsEnvironment, MadeUpApple>;
  logs: string[];
  close(): Promise<void>;
}

export const createWorld = async (over: Partial<BridgeConfig> = {}): Promise<World> => {
  const keys = { production: appleKey("PRODUCTION"), sandbox: appleKey("SANDBOX000") };
  const apple = {
    production: new MadeUpApple({ ...APPLE, keys: [keys.production] }),
    sandbox: new MadeUpApple({ ...APPLE, keys: [keys.sandbox] }),
  };
  await apple.production.start();
  await apple.sandbox.start();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const bridge = await runBridge(
    makeConfig({
      origin: base,
      port,
      secretKey: TEST_SECRET_KEYS.bridge,
      apns: { ...APPLE, keys },
      apnsUrls: { production: apple.production.url, sandbox: apple.sandbox.url },
      // All phones of a test come from one address.
      limits: { ...DEFAULT_LIMITS, handlesPerAddressHour: 1000, codesPerMinute: 1000 },
      logLevel: "debug",
      ...over,
    }),
    (line) => logs.push(line),
  );
  return {
    base,
    apple,
    logs,
    close: async () => {
      await bridge.close();
      await apple.production.stop();
      await apple.sandbox.stop();
    },
  };
};
