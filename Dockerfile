# syntax=docker/dockerfile:1

# --- Stage 1: Build TypeScript & prune devDependencies ---
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsconfig.public.json ./
RUN npm ci

COPY bin ./bin
COPY src ./src
COPY skills ./skills
COPY scripts ./scripts
COPY om.config.json README.md ./
RUN npm run build && npm prune --omit=dev

# --- Stage 2: Hardened non-root runtime image ---
FROM node:22-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates bubblewrap git \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/bin ./bin
COPY --from=builder --chown=node:node /app/skills ./skills
COPY --from=builder --chown=node:node /app/om.config.json ./om.config.json

RUN mkdir -p /data/memory /data/workspace \
  && chown -R node:node /data

USER node

ENV NODE_ENV=production \
    OM_ENV=production \
    OM_LOG_FORMAT=json \
    OM_AUDIT_STDOUT=true \
    OM_GATEWAY_PORT=3000 \
    OM_MEMORY_DIR=/data/memory \
    OM_WORKSPACE_DIR=/data/workspace

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.OM_GATEWAY_PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "bin/om.js", "gateway", "--host", "0.0.0.0"]
