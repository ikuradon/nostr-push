# syntax=docker/dockerfile:1
# Reference gateway image. Build from the repository root:
#   docker build -f packages/gateway/Dockerfile -t nostr-push-gateway .
# No configuration or secret is baked in: pass the environment at run time (see .env.example
# and the README's "Docker" section). The database lives in the /data volume.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /src
# The version in the root package.json's packageManager (corepack is not bundled with every
# Node release).
RUN npm install --global --no-fund --no-audit pnpm@10.33.2
# Manifests first, so the dependency layer is reused while only sources change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/gateway/package.json packages/gateway/
RUN pnpm install --frozen-lockfile --filter @nostr-push/gateway...
COPY packages/protocol packages/protocol
COPY packages/gateway packages/gateway
# protocol's dist must exist before deploy: deploy copies the files its package.json lists.
# nostr-tools names typescript as a peer, so pnpm deploys a compiler the gateway never loads:
# it is removed (and links left dangling by that) to keep it out of the image.
RUN pnpm --filter @nostr-push/gateway... run build \
  && pnpm --filter @nostr-push/gateway deploy --legacy --prod /out \
  && test -f /out/node_modules/@nostr-push/protocol/dist/index.js \
  && rm -rf /out/node_modules/.pnpm/typescript@* /out/node_modules/.pnpm/@typescript+* \
    /out/node_modules/.pnpm/node_modules/typescript /out/node_modules/.pnpm/node_modules/@typescript \
  && find /out/node_modules -xtype l -delete \
  && ! find /out/node_modules -maxdepth 4 \( -name typescript -o -name "@typescript" \) | grep -q .

FROM node:${NODE_VERSION}-slim
ENV NODE_ENV=production \
    DB_PATH=/data/gateway.sqlite \
    PORT=8080
WORKDIR /app
# Owned by root and read-only for the runtime user; only /data is writable.
COPY --from=build /out /app
COPY packages/gateway/start.sh /app/start.sh
RUN mkdir /data && chown node:node /data
# `root` only for a host that mounts volumes for root alone, as some platforms do: start.sh then hands
# /data over and goes on as `node`. An argument, because they pass their settings to the build as well.
ARG START_AS=node
USER ${START_AS}
VOLUME ["/data"]
EXPOSE 8080
# /healthz is 503 until every attached relay is subscribed and caught up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["sh", "/app/start.sh"]
