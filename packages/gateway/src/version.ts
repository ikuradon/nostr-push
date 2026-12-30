import { readFileSync } from "node:fs";

/** Of the package this file belongs to: `src` and `dist` lie at the same depth. */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
