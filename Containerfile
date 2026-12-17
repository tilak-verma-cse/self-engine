# Multi-stage Podman/Docker build for Self Engine Hub + Dashboard
FROM node:22-alpine AS builder

WORKDIR /app

# Copy workspace manifests first for dependency caching
COPY package.json package-lock.json* ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/backend/package.json packages/backend/package.json
COPY packages/mcp-server/package.json packages/mcp-server/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/dashboard/package.json packages/dashboard/package.json

RUN npm install --workspaces --include-workspace-root

# Copy source and build all workspace packages (including Dashboard)
COPY packages/ packages/
RUN npm run build

# Prune devDependencies for a lean production image
RUN npm prune --omit=dev --workspaces --include-workspace-root


FROM node:22-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4040 \
    SELF_ENGINE_DATA_DIR=/data/hub-data \
    SELF_ENGINE_DASHBOARD_DIST=/app/packages/dashboard/dist

# Copy production dependencies and built artifacts
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/storage/package.json ./packages/storage/package.json
COPY --from=builder /app/packages/storage/dist ./packages/storage/dist
COPY --from=builder /app/packages/backend/package.json ./packages/backend/package.json
COPY --from=builder /app/packages/backend/dist ./packages/backend/dist
COPY --from=builder /app/packages/dashboard/package.json ./packages/dashboard/package.json
COPY --from=builder /app/packages/dashboard/dist ./packages/dashboard/dist

# Prepare persistent data directory and run as non-root user
RUN mkdir -p /data/hub-data && chown -R node:node /app /data

USER node

EXPOSE 4040

VOLUME ["/data/hub-data"]

CMD ["node", "packages/backend/dist/local/cli.js", "start", "--host", "0.0.0.0", "--port", "4040"]
