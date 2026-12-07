import { defineProject } from "vitest/config";

export default defineProject({
  resolve: { conditions: ["@nostr-push/source"] },
  ssr: { resolve: { conditions: ["@nostr-push/source"] } },
  test: { name: "protocol", environment: "node" },
});
