# syntax=docker/dockerfile:1.6

# --- builder: install all deps, compile TS, run tests -----------------------
FROM node:20-alpine AS builder

WORKDIR /build

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY tests ./tests

RUN npm run build

# --- runtime: compiled JS only, zero node_modules ---------------------------
FROM node:20-alpine AS runtime

WORKDIR /app

COPY --from=builder /build/dist ./dist
COPY package.json LICENSE ./

RUN addgroup -S app && adduser -S app -G app \
    && chown -R app:app /app
USER app

ENV NODE_ENV=production

ENTRYPOINT ["node", "/app/dist/main.js"]
