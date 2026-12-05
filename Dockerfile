# IdolHire API image. Build: docker build -t idolhire-api .
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Falls back to install if the lockfile is out of sync with package.json.
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

FROM node:22-alpine
ENV NODE_ENV=production UV_THREADPOOL_SIZE=8
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Run as the unprivileged "node" user that ships with the image.
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-8000}/api/health || exit 1
CMD ["node", "server.js"]
