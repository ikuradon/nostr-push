/**
 * Logging that cannot carry event content, previews, payloads, private mutes, tokens or full
 * endpoints: callers pass only whitelisted fields, and pubkeys are logged as salted hashes.
 */
import { createHash } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Field names a log line may carry. Anything else is dropped. */
const ALLOWED = new Set([
  "sub",
  "relay",
  "conn",
  "group",
  "kind",
  "category",
  "status",
  "code",
  "reason",
  "count",
  "host",
  "ms",
  "attempt",
  "port",
  "origin",
  "user",
  "error",
  "phase",
  "since",
  "pending",
]);

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Salted hash of a pubkey for correlation without disclosure. */
  user(pubkey: string): string;
}

export type LogSink = (line: string) => void;

export const createLogger = (
  opts: { level?: LogLevel; salt?: string; sink?: LogSink } = {},
): Logger => {
  const min = ORDER[opts.level ?? "info"];
  const salt = opts.salt ?? "";
  const sink = opts.sink ?? ((line: string) => process.stderr.write(`${line}\n`));
  const emit = (level: LogLevel, msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[level] < min) {
      return;
    }
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!ALLOWED.has(k)) {
        continue;
      }
      if (k === "error") {
        safe.error = v instanceof Error ? v.name : typeof v === "string" ? v.slice(0, 80) : "error";
      } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        safe[k] = v;
      }
    }
    sink(JSON.stringify({ t: new Date().toISOString(), level, msg, ...safe }));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    user: (pubkey) => createHash("sha256").update(salt).update(pubkey).digest("hex").slice(0, 12),
  };
};

/** Origin and path depth only: never the full endpoint. */
export const endpointHost = (endpoint: string): string => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid";
  }
};
