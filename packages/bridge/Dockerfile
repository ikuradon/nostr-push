# syntax=docker/dockerfile:1
# Bridge image. Build from the repository root:
#   docker build -f packages/bridge/Dockerfile -t nostr-push-bridge .
# No configuration or secret is baked in: pass the environment at run time (see .env.example
# and the README) and mount Apple's keys. The database lives in the /data volume, the only place
# it writes to: the root can be read-only.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /src
# The version in the root package.json's packageManager (corepack is not bundled with every
# Node release).
RUN npm install --global --no-fund --no-audit pnpm@10.33.2
# Manifests first, so the dependency layer is reused while only sources change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/bridge/package.json packages/bridge/
# Only the tests need the gateway, but pnpm refuses a workspace that lacks it.
COPY packages/gateway/package.json packages/gateway/
RUN pnpm install --frozen-lockfile --filter @nostr-push/bridge...
COPY packages/protocol packages/protocol
COPY packages/bridge packages/bridge
# protocol's dist must exist before deploy: deploy copies the files its package.json lists.
RUN pnpm --filter @nostr-push/protocol --filter @nostr-push/bridge run build \
  && pnpm --filter @nostr-push/bridge deploy --legacy --prod /out \
  && test -f /out/node_modules/@nostr-push/protocol/dist/index.js

FROM node:${NODE_VERSION}-slim
ENV NODE_ENV=production \
    DB_PATH=/data/bridge.sqlite \
    PORT=8081
WORKDIR /app
# Owned by root and read-only for the runtime user; only /data is writable.
COPY --from=build /out /app
RUN mkdir /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8081
# /healthz is 503 while the database cannot be written, and without any of Apple's keys.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "dist/main.js"]
