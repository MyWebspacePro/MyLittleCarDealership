# ── Build-Stage ──────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app

# Workspace-Manifeste zuerst (Layer-Cache für npm ci)
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci

# Quellcode + Prisma-Client generieren
COPY apps/api apps/api
RUN npm exec -w apps/api -- prisma generate && npm run build -w apps/api

# ── Runtime-Stage ─────────────────────────────────────────────
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app /app
# OpenSSL für Prisma
RUN apk add --no-cache openssl

WORKDIR /app/apps/api
EXPOSE 3001
CMD ["node", "dist/server.js"]
