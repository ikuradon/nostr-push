#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the bridge. */
import { loadConfig } from "./config.ts";
import { runBridge } from "./run.ts";

const bridge = await runBridge(loadConfig());

const shutdown = async () => {
  await bridge.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
