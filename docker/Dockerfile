# WhatsApp agent image. Build context = repo root.
# Native modules (better-sqlite3, sqlite-vec) are installed INSIDE the image, so the right
# build for the CPU (amd64 on a VPS, arm64 on Apple Silicon) is picked automatically.
FROM node:22-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Build-only tools: skip native compilation (typescript does not need it).
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Test phrasings for `node dist/eval-intents.js` (the "Check how well it understands you" step).
COPY tests/fixtures/intent-phrases.json ./tests/fixtures/intent-phrases.json
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "dist/main.js"]
