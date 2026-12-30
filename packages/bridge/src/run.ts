/** The whole bridge as one process runs it: database, APNs connections, server, clean-up. */
import { counted, Http2ApnsClient, tokenProviders } from "./apns.ts";
import { Bridge } from "./bridge.ts";
import type { BridgeConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { Metrics } from "./metrics.ts";
import { createBridgeServer, listen } from "./server.ts";
import { HandleStore } from "./store.ts";

const SWEEP_EVERY_MS = 600_000;

export interface RunningBridge {
  port: number;
  /** Takes no more requests, finishes those on their way, and ends. */
  close(): Promise<void>;
}

export const runBridge = async (
  config: BridgeConfig,
  sink?: (line: string) => void,
): Promise<RunningBridge> => {
  const log = createLogger(config.logLevel, config.logSalt, sink);
  for (const env of ["production", "sandbox"] as const) {
    if (!config.apns?.keys[env]) {
      log.warn("no APNs key for this environment: it takes no registrations", { env });
    }
  }
  const store = new HandleStore(config.dbPath);
  const metrics = new Metrics(() =>
    store.counts().map(({ environment, state, n }) => ({
      labels: { env: environment, state },
      value: n,
    })),
  );
  const apns = counted(
    new Http2ApnsClient({ urls: config.apnsUrls, tokens: tokenProviders(config.apns) }),
    metrics,
  );
  const bridge = new Bridge({ config, store, apns, log });
  bridge.sweep();
  const sweeping = setInterval(() => bridge.sweep(), SWEEP_EVERY_MS);
  const { maxBodyBytes, trustProxy, metricsToken } = config;
  const server = createBridgeServer(bridge, {
    maxBodyBytes,
    trustProxy,
    log,
    metrics,
    metricsToken,
  });
  const port = await listen(server, config.port, config.listenHost);
  log.info("listening", { port });
  return {
    port,
    close: async () => {
      clearInterval(sweeping);
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeIdleConnections();
      });
      apns.close();
      store.close();
    },
  };
};
