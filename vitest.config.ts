import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["@nostr-push/source"],
  },
  ssr: {
    resolve: {
      conditions: ["@nostr-push/source"],
      externalConditions: ["@nostr-push/source"],
    },
  },
  test: {
    projects: ["packages/*", "examples/*"],
  },
});
