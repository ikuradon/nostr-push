#!/usr/bin/env node
/** Writes `fixtures/native` anew. */
import { mkdirSync, writeFileSync } from "node:fs";
import { NATIVE_FIXTURES, nativeFixtures } from "../support/native.ts";

mkdirSync(NATIVE_FIXTURES, { recursive: true });
for (const [name, text] of Object.entries(await nativeFixtures())) {
  writeFileSync(new URL(name, NATIVE_FIXTURES), text);
}
