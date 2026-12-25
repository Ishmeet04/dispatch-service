# One image, two processes (README, "Deploy"):
#   API       the default command below; the host routes HTTPS to $PORT (8000 if unset)
#   worker    the same image with the command: node src/worker.js
#   migrate   once per release, before the new API starts: node scripts/migrate.mjs
# Configuration comes from the host's environment (see .env.example). No .env file is copied.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# No dependency needs its install script: the two that have one are an install-telemetry
# ping (@scarf/scarf) and an optional native speed-up that BullMQ works without.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts
USER node
EXPOSE 8000
CMD ["node", "src/server.js"]
