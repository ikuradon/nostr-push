#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the bridge. */
import { type ApnsSender, ApnsTokenProvider, Http2ApnsClient } from "./apns.ts";
import { Bridge } from "./bridge.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createBridgeServer, listen } from "./server.ts";
import { HandleStore } from "./store.ts";

const config = loadConfig();
const log = createLogger(config.logLevel, config.logSalt);
const store = new HandleStore(config.dbPath);
const apns: ApnsSender = config.apns
  ? new Http2ApnsClient({ urls: config.apnsUrls, tokens: new ApnsTokenProvider(config.apns) })
  : {
      // Without APNs credentials every delivery is a configuration failure (502).
      send: async () => ({ status: 403, reason: "MissingProviderToken" }),
      close: () => {},
    };
if (!config.apns) {
  log.warn("APNs credentials not configured; deliveries will fail with 502");
}
const bridge = new Bridge({ config, store, apns, log });
const server = createBridgeServer(bridge, { maxBodyBytes: config.maxBodyBytes, log });
const port = await listen(server, config.port, config.listenHost);
log.info("listening", { port });

const shutdown = () => {
  server.close();
  apns.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
