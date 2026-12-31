# The SDK as it was before `opt_in_categories`

Browser apps are built with one version of the SDK and stay on it for months, while the gateway they
talk to is updated. `packages/gateway/test/old-client.test.ts` does with the SDK of commit `f5f137d`,
the last one before `zap`, `quote` and `post`, what such an app does, and compares every byte.

| File | What it is |
| --- | --- |
| `sdk.js` | `createNostrPush` of `/manager`, `NostrPushClient` and `MemoryRecordStore` of that commit, bundled into one file by esbuild (ESM, `es2022`, minified, with the package condition `@nostr-push/source`) |
| `answers.txt` | What it sent and got from the gateway of the same commit and what the browser was woken with: the test run in a checkout of `f5f137d` with `RECORD_ANSWERS=<path>`. Addresses, keys, tokens and times are replaced by names |

Neither is made anew with later code: that would compare the gateway with itself. When a later change
means to alter an answer, change the line in `answers.txt` by hand, so that the review of that change
shows what an app in use will see.
