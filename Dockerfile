# ---- build: install all deps, compile TypeScript, then drop dev deps ----
# The full (non-slim) image already contains python3, make and g++, which better-sqlite3 needs: its install
# step runs `node-gyp rebuild` and does not download a prebuilt binary. Same Debian release as the runtime
# stage, so the compiled addon is ABI-compatible there.
FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime: no compiler, no sources, non-root ----
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TZ=Asia/Taipei \
    DATABASE_PATH=/app/data/bot.db
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
VOLUME ["/app/data"]
# Node is PID 1 and handles SIGTERM itself (see src/index.ts), so `docker stop` shuts down cleanly.
CMD ["node", "dist/index.js"]
