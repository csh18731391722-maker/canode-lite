FROM node:20-bookworm-slim AS web-build
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev
COPY server/ ./server/
COPY --from=web-build /build/web/dist ./web/dist
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN cd server && npx prisma generate --schema prisma/schema.prisma && chmod +x /app/docker-entrypoint.sh
ENV PORT=4173 NODE_ENV=production
EXPOSE 4173
ENTRYPOINT ["/app/docker-entrypoint.sh"]
