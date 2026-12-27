FROM node:24-bookworm-slim AS build
WORKDIR /app/cdc
COPY cdc/package*.json ./
RUN npm ci --no-audit --no-fund
COPY cdc/tsconfig.json ./
COPY cdc/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/cdc
COPY --from=build /app/cdc/package.json ./
COPY --from=build /app/cdc/node_modules ./node_modules
COPY --from=build /app/cdc/dist ./dist
COPY database/postgres/005_sync_state.sql database/postgres/006_incremental_sync.sql /app/database/postgres/
USER node
EXPOSE 9101
HEALTHCHECK --interval=5s --timeout=4s --start-period=10s --retries=2 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:9101/health',{signal:AbortSignal.timeout(2500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/container.js"]
