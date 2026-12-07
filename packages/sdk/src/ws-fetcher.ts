/**
 * The built-in `EventFetcher` (design §6.3): one plain WebSocket per relay, `REQ` with a random
 * subscription id, stop on `EOSE`/`CLOSED`/timeout, `CLOSE` sent, socket closed. No pool, no
 * reconnects, no NIP-42 AUTH (a relay that answers `auth-required:` is skipped). Zero
 * dependencies; verification is the caller's (`queryVerified`).
 */
import { randomId } from "@nostr-push/protocol";
import { feed } from "./feed.ts";
import type { EventFetcher, FetchCandidate } from "./relays.ts";

/** The part of a browser `WebSocket` the fetcher uses. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (event: { data?: unknown }) => void,
  ): void;
}

export interface BuiltinFetcherOptions {
  /** Bound per relay (ms, default 8000). */
  timeoutMs?: number;
  /** Sockets open at once (default 4). */
  maxConcurrent?: number;
  /** Opens a socket (default: the global `WebSocket`). */
  webSocket?: (url: string) => WebSocketLike;
}

/** Larger frames are ignored. */
const MAX_FRAME = 256 * 1024;
/** Events taken per relay and query. */
const MAX_EVENTS = 100;
const OPEN = 1;

const globalSocket = (url: string): WebSocketLike => {
  const WS = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!WS) {
    throw new Error("WebSocket is not available");
  }
  return new WS(url);
};

export const builtinFetcher = (opts: BuiltinFetcherOptions = {}): EventFetcher => ({
  query: (filter, relays, { signal }) =>
    feed<FetchCandidate>(signal, (push, end) => {
      const timeoutMs = opts.timeoutMs ?? 8000;
      const open = opts.webSocket ?? globalSocket;
      const waiting = [...relays];
      const stops = new Set<() => void>();
      let running = 0;
      const next = (): void => {
        if (waiting.length === 0 && running === 0) {
          end();
        }
        while (running < (opts.maxConcurrent ?? 4) && waiting.length > 0) {
          running++;
          run(waiting.shift() as string);
        }
      };
      const run = (relay: string): void => {
        const sub = randomId(64);
        let ws: WebSocketLike | undefined;
        let events = 0;
        let finished = false;
        const stop = (close: boolean) => {
          if (finished) {
            return;
          }
          finished = true;
          clearTimeout(timer);
          stops.delete(halt);
          try {
            if (close && ws?.readyState === OPEN) {
              ws.send(JSON.stringify(["CLOSE", sub]));
            }
            ws?.close();
          } catch {
            // Closing is best effort.
          }
          running--;
          next();
        };
        const halt = () => stop(true);
        stops.add(halt);
        const timer = setTimeout(halt, timeoutMs);
        try {
          ws = open(relay);
          ws.addEventListener("open", () => {
            try {
              ws?.send(JSON.stringify(["REQ", sub, filter]));
            } catch {
              stop(false);
            }
          });
          ws.addEventListener("message", ({ data }) => {
            if (finished || typeof data !== "string" || data.length > MAX_FRAME) {
              return;
            }
            let msg: unknown;
            try {
              msg = JSON.parse(data);
            } catch {
              return;
            }
            if (!Array.isArray(msg) || msg[1] !== sub) {
              return;
            }
            if (msg[0] === "EVENT" && msg.length === 3) {
              push({ event: msg[2], relay });
              if (++events >= MAX_EVENTS) {
                halt();
              }
            } else if (msg[0] === "EOSE") {
              halt();
            } else if (msg[0] === "CLOSED") {
              // Includes `auth-required:`: no AUTH in v1, the relay is skipped.
              stop(false);
            }
          });
          ws.addEventListener("close", () => stop(false));
          ws.addEventListener("error", () => stop(false));
        } catch {
          stop(false);
        }
      };
      next();
      return () => {
        waiting.length = 0;
        for (const halt of [...stops]) {
          halt();
        }
      };
    }),
});
