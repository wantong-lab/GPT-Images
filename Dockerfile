FROM node:22.12-bookworm-slim AS key-init
WORKDIR /app
COPY docker/init-service-keys.sh /usr/local/bin/init-service-keys
RUN chmod 0755 /usr/local/bin/init-service-keys
USER root
ENTRYPOINT ["/usr/local/bin/init-service-keys"]

FROM node:22.12-bookworm-slim AS pairing-agent
WORKDIR /app
COPY docker/pairing-agent.mjs ./pairing-agent.mjs
USER node
EXPOSE 3100
CMD ["node", "pairing-agent.mjs"]

FROM oven/bun:1.3.13 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM dependencies AS build
COPY . .
RUN bun run check && bun run build && bun run build:worker

FROM node:22.12-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/build ./build
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/scripts ./scripts
USER node
EXPOSE 3000
CMD ["node", "build"]

FROM node:22.12-bookworm-slim AS worker
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/worker-dist ./worker-dist
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/scripts ./scripts
USER node
CMD ["node", "worker-dist/index.js"]

FROM oven/bun:1.3.13 AS migrate
WORKDIR /app
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/src ./src
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
USER bun
CMD ["bun", "run", "scripts/migrate.ts"]
