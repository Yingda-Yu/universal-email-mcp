FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY docs ./docs
COPY examples ./examples

# Config/data are mounted as volumes; credentials stay OUT of the image.
ENV EMAIL_MCP_CONFIG=/data/accounts.json \
    EMAIL_MCP_DATA_DIR=/data \
    EMAIL_ENGINE_HOST=0.0.0.0 \
    EMAIL_ENGINE_PORT=8787

VOLUME ["/data"]
EXPOSE 8787

# Requires EMAIL_ENGINE_API_TOKEN (non-loopback bind) — set via environment.
CMD ["node", "dist/engine.js"]
