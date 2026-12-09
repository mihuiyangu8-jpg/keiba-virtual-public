FROM node:24-alpine
WORKDIR /app
COPY package.json ./
# No external dependencies: the app uses only Node.js built-ins
# (node:sqlite for the local fallback, fetch for the Turso HTTP API).
COPY src ./src
COPY public ./public
ENV NODE_ENV=production
# Production data lives in Turso: pass TURSO_DATABASE_URL and
# TURSO_AUTH_TOKEN at runtime (e.g. docker run -e ...). DATA_DIR below
# is only for the local SQLite fallback when those are not set.
ENV DATA_DIR=/data
EXPOSE 3000
CMD ["node", "src/server.js"]
