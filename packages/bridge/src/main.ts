#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the bridge. */
import { Http2ApnsClient, tokenProviders } from "./apns.ts";
import { Bridge } from "./bridge.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createBridgeServer, listen } from "./server.ts";
import { HandleStore } from "./store.ts";

const config = loadConfig();
const log = createLogger(config.logLevel, config.logSalt);
const store = new HandleStore(config.dbPath);
const apns = new Http2ApnsClient({ urls: config.apnsUrls, tokens: tokenProviders(config.apns) });
for (const env of ["production", "sandbox"] as const) {
  if (!config.apns?.keys[env]) {
    log.warn("no APNs key for this environment: it takes no registrations", { env });
  }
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
