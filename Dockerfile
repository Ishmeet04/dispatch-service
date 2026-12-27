# One image, two processes (README, "Deploy"). scripts/start.sh applies pending migrations,
# then starts the process that TOMATO_PROCESS names:
#   API       TOMATO_PROCESS unset or server; the host routes HTTPS to $PORT (8000 if unset)
#   worker    TOMATO_PROCESS=worker (or run the command: node src/worker.js)
#   both      TOMATO_PROCESS=all: API and worker as two processes in one container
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
CMD ["sh", "scripts/start.sh"]
