/**
 * Logging without bodies, device tokens, secrets or full endpoints: callers pass whitelisted
 * fields only, and handles are logged as salted hashes.
 */
import { createHash } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const ALLOWED = new Set([
  "handle",
  "env",
  "status",
  "reason",
  "code",
  "count",
  "ms",
  "port",
  "error",
]);

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Salted hash of a handle. */
  handle(h: string): string;
}

export const createLogger = (
  level: LogLevel,
  salt: string,
  sink: (line: string) => void = (l) => process.stderr.write(`${l}\n`),
): Logger => {
  const emit = (l: LogLevel, msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[l] < ORDER[level]) {
      return;
    }
    const out: Record<string, unknown> = { t: new Date().toISOString(), level: l, msg };
    for (const [k, v] of Object.entries(fields)) {
      if (ALLOWED.has(k) && (typeof v === "string" || typeof v === "number")) {
        out[k] = v;
      }
    }
    sink(JSON.stringify(out));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    handle: (h) => createHash("sha256").update(`${salt}\n${h}`).digest("hex").slice(0, 16),
  };
};
