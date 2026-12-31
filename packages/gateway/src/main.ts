#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the gateway. */
import { loadConfig } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { withOwnKeys } from "./instance-keys.ts";

const gateway = new Gateway(loadConfig(withOwnKeys(process.env)));
await gateway.start();

const shutdown = async () => {
  await gateway.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
