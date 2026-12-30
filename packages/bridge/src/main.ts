#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the bridge. */
import { loadConfig } from "./config.ts";
import { runBridge } from "./run.ts";

// The database holds device tokens: other users of the machine do not get to read a new one.
process.umask(0o077);

const bridge = await runBridge(loadConfig());

const shutdown = async () => {
  await bridge.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
