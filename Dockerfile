FROM node:20-bookworm

USER root
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg webp imagemagick git python3 build-essential && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /home/node/code-breaker
COPY . .
RUN chown -R node:node /home/node/code-breaker

USER node
RUN npm ci --omit=dev --no-audit --no-fund

ENV NODE_ENV=production
EXPOSE 5000
CMD ["node", "pairing/server.js"]
