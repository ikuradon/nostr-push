#!/usr/bin/env node
/** Admin CLI entry (`nostr-push-admin`): see `admin.ts`. */
import { runAdmin } from "./admin.ts";

process.exitCode = runAdmin(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
});
