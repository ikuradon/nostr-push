#!/usr/bin/env node
/** Prints a fresh VAPID key pair as environment lines. */
import { generateVapidKeys } from "@nostr-push/protocol/webpush";

const k = await generateVapidKeys();
process.stdout.write(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\n`);
