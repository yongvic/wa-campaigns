# Multi-stage: build the dashboard and the server, then run one Node process.

# Every dependency, compiled once (better-sqlite3 needs a C++ toolchain).
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY dashboard/package.json ./dashboard/
RUN npm ci

FROM deps AS build
COPY server ./server
COPY dashboard ./dashboard
RUN npm run build -w dashboard && npm run build -w server

# Runtime dependencies only, already compiled: the final image needs no compiler.
FROM deps AS prod-deps
RUN npm prune --omit=dev && mkdir -p server/node_modules

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/app/data
ENV STATIC_DIR=/app/dashboard/dist
COPY package.json ./
COPY server/package.json ./server/
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
RUN mkdir -p /app/data
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
