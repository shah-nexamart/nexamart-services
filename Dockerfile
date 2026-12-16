FROM node:22-bookworm-slim AS base
WORKDIR /app/security
COPY security/package*.json ./
RUN npm ci --no-audit --no-fund
COPY security/tsconfig.json ./
COPY security/src src
RUN npm run build
FROM base AS gateway
WORKDIR /app/gateway
COPY gateway/package*.json ./
RUN npm ci --no-audit --no-fund
COPY gateway/tsconfig.json ./
COPY gateway/src src
RUN npm run build
USER node
CMD ["node","dist/server.js"]
FROM base AS core
WORKDIR /app/services
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates
COPY services/package*.json ./
COPY services/prisma prisma
RUN npm ci --no-audit --no-fund
COPY services/tsconfig.json ./
COPY services/src src
RUN npm run build
USER node
CMD ["node","dist/main.js"]
