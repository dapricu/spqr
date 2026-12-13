# SPQR on a VPS with Docker, next to other services (the lumirogue.com server): two images from one build.
#   indexer  the service (follower, backfiller, refresher, hourly export to public/data), no open port
#   web      the static site plus public/data, served on :8080 to the host's reverse proxy (which does HTTPS)
# Build context: the repository root.  See deploy/compose.yml and deploy/ship.sh.

FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
# npm 11 may skip install scripts: approve the two native/binary packages and rebuild them explicitly
RUN npm ci && (npm approve-scripts better-sqlite3 esbuild >/dev/null 2>&1 || true) && npm rebuild better-sqlite3 esbuild \
  && node -e "new (require('better-sqlite3'))(':memory:').close()"
COPY . .
RUN npm run build && npm run build:site
# Absolute URLs for link previews (the GitHub Pages publisher does this on every push; here it is done once)
ARG SITE_URL=https://spqr.lumirogue.com/
RUN sed -i "s#__SITE_URL__#${SITE_URL}#g" site/dist/index.html

FROM node:24-bookworm-slim AS indexer
WORKDIR /app
ENV NODE_ENV=production AQR_HOME=/app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/config ./config
USER node
CMD ["node", "dist/src/main.js", "run"]

FROM caddy:2.11.2-alpine@sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d AS web
# The image's binary carries the cap_net_bind_service file capability; with cap_drop ALL and no-new-privileges its exec
# fails ("operation not permitted"). The site listens on 8080, so the capability is dropped from the binary instead.
RUN apk add --no-cache libcap && setcap -r /usr/bin/caddy && apk del libcap
COPY deploy/web.Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/site/dist /srv/site
