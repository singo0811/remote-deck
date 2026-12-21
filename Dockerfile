FROM node:22-alpine AS web-builder
WORKDIR /src
COPY package.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
RUN npm install --workspace @remote-deck/shared --workspace @remote-deck/web
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm --workspace @remote-deck/web run build

FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/relay-server/package.json packages/relay-server/
COPY apps/web/package.json apps/web/
RUN npm install --omit=dev --workspace @remote-deck/shared --workspace @remote-deck/relay-server
COPY packages/shared packages/shared
COPY packages/relay-server packages/relay-server
COPY --from=web-builder /src/apps/web/dist apps/web/dist
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production PORT=8080 RELAY_HOST=0.0.0.0 RELAY_DATA_DIR=/data
EXPOSE 8080
VOLUME ["/data"]
CMD ["sh", "-c", "RELAY_PORT=${PORT:-8080} exec node packages/relay-server/src/cli.mjs"]
