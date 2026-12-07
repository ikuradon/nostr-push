/**
 * Read policy hook (GUIDE §2.1): `may_read(recipient | anonymous, event) → allow | deny`,
 * reproducing the attached relay's per-event policy. Anything but `allow` denies. A failure
 * to answer (timeout, crash) is reported as `error`: it denies now, but the event is not
 * marked seen, so a later delivery of it is evaluated again.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { NostrEvent } from "@nostr-push/protocol";
import type { MayReadMode } from "./config.ts";

export const ANONYMOUS = "anonymous";
export type Reader = string | typeof ANONYMOUS;
export type Decision = "allow" | "deny" | "error";

export interface ReadPolicy {
  mayRead(who: Reader, event: NostrEvent): Promise<Decision>;
  close(): void;
}

/** Default: deny everything (the operator must enable a policy explicitly). */
export const denyAll: ReadPolicy = { mayRead: async () => "deny", close: () => {} };

/** Reference hook: the recipient is in a `p` tag; `deny` for anonymous. */
export const pTagPolicy: ReadPolicy = {
  mayRead: async (who, event) =>
    who !== ANONYMOUS && event.tags.some((t) => t[0] === "p" && t[1] === who) ? "allow" : "deny",
  close: () => {},
};

/** Function hook (embedding, tests). Errors and slow answers deny. */
export const functionPolicy = (
  fn: (who: Reader, event: NostrEvent) => Decision | Promise<Decision>,
  timeoutMs = 1000,
): ReadPolicy => ({
  mayRead: async (who, event) => {
    try {
      const r = await Promise.race([
        Promise.resolve(fn(who, event)),
        new Promise<Decision>((resolve) => setTimeout(() => resolve("error"), timeoutMs).unref()),
      ]);
      return r === "allow" || r === "error" ? r : "deny";
    } catch {
      return "error";
    }
  },
  close: () => {},
});

/**
 * JSON-lines plugin over stdin/stdout. Request: `{"id":n,"who":"<hex>|anonymous","event":{…}}`,
 * answer: `{"id":n,"result":"allow"|"deny"}`.
 */
export const commandPolicy = (command: string, timeoutMs = 1000): ReadPolicy => {
  let child: ChildProcess | undefined;
  let next = 1;
  const waiting = new Map<number, (d: Decision) => void>();
  const start = (): ChildProcess => {
    const c = spawn(command, { stdio: ["pipe", "pipe", "ignore"], shell: false });
    const rl = createInterface({ input: c.stdout as NodeJS.ReadableStream });
    rl.on("line", (line) => {
      try {
        const m = JSON.parse(line) as { id?: number; result?: string };
        const w = typeof m.id === "number" ? waiting.get(m.id) : undefined;
        if (w && m.id !== undefined) {
          waiting.delete(m.id);
          w(m.result === "allow" ? "allow" : "deny");
        }
      } catch {
        // ignore malformed lines
      }
    });
    c.on("exit", () => {
      child = undefined;
      for (const w of waiting.values()) {
        w("error");
      }
      waiting.clear();
    });
    c.on("error", () => {
      child = undefined;
    });
    return c;
  };
  return {
    mayRead: (who, event) =>
      new Promise<Decision>((resolve) => {
        child ??= start();
        const id = next++;
        const timer = setTimeout(() => {
          waiting.delete(id);
          resolve("error");
        }, timeoutMs);
        timer.unref();
        waiting.set(id, (d) => {
          clearTimeout(timer);
          resolve(d);
        });
        try {
          child.stdin?.write(`${JSON.stringify({ id, who, event })}\n`);
        } catch {
          waiting.delete(id);
          clearTimeout(timer);
          resolve("error");
        }
      }),
    close: () => {
      child?.kill();
      child = undefined;
    },
  };
};

export const policyFromConfig = (mode: MayReadMode): ReadPolicy => {
  switch (mode.type) {
    case "p-tag":
      return pTagPolicy;
    case "command":
      return commandPolicy(mode.command);
    default:
      return denyAll;
  }
};
