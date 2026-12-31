#!/usr/bin/env node
/** CLI entry: reads configuration from the environment and runs the gateway. */
import { loadConfig } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { withOwnKeys } from "./instance-keys.ts";

const gateway = new Gateway(loadConfig(withOwnKeys(process.env)), {
  onWiped: () => process.exit(0),
});
await gateway.start();

const code = gateway.setup?.firstCode();
if (code !== undefined) {
  // Beside the log and not in it: a log is shown to others.
  process.stdout.write(`
No signer is paired with this server yet. Open its page and enter the code:

    ${gateway.config.origin}/setup
    ${code}

The code works until a signer is paired, or the server starts again. Give it to nobody.

`);
}

const shutdown = async () => {
  await gateway.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
