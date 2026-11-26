FROM oven/bun:1.4.5 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM oven/bun:1.4.5
WORKDIR /app
COPY --from=dependencies --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun . .
USER bun
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=/tmp/bun-cache
EXPOSE 3000
CMD ["bun", "src/main.ts"]
