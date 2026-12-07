import { defineProject } from "vitest/config";

export default defineProject({
  resolve: { conditions: ["@nostr-push/source"] },
  ssr: { resolve: { conditions: ["@nostr-push/source"] } },
  test: { name: "apns-bridge", environment: "node", testTimeout: 30000, hookTimeout: 30000 },
});
