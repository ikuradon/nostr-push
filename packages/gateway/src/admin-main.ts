#!/usr/bin/env node
/** Admin CLI entry (`nostr-push-admin`): see `admin.ts` and `admin-setup.ts`. */
import { ADMIN_USAGE, runAdmin } from "./admin.ts";
import { runSetup, SETUP_COMMANDS } from "./admin-setup.ts";

const args = process.argv.slice(2);
const io = {
  out: (line: string) => process.stdout.write(`${line}\n`),
  err: (line: string) => process.stderr.write(`${line}\n`),
  env: process.env,
  terminal: process.stdout.isTTY === true,
};
process.exitCode = args.some((a) => SETUP_COMMANDS.includes(a))
  ? await runSetup(args, io, ADMIN_USAGE)
  : runAdmin(args, io);
