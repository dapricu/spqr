#!/bin/sh
# Sends the code to the server and rebuilds and restarts SPQR there (/srv/spqr), without a registry: the server builds
# the images. From Git Bash, at the repository root:   sh deploy/ship.sh
# The server: SPQR_SERVER=user@host, or that line in deploy/server.local.env (outside git). SSH key: SPQR_SSH_KEY,
# or ~/.ssh/cabdell_vps. The settings (/srv/spqr/aqr.env), the database and the data stay on the server.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [ -f "$ROOT/deploy/server.local.env" ]; then . "$ROOT/deploy/server.local.env"; fi
: "${SPQR_SERVER:?set SPQR_SERVER=user@host, or that line in deploy/server.local.env}"
KEY="${SPQR_SSH_KEY:-$HOME/.ssh/cabdell_vps}"
s() { ssh -i "$KEY" -o BatchMode=yes "$SPQR_SERVER" "$@"; }

echo "== code"
tar -C "$ROOT" -czf - --exclude=./node_modules --exclude=./dist --exclude=./site/dist --exclude=./var \
  --exclude=./public/data --exclude=./.secrets --exclude=./.git --exclude=./test --exclude=./deploy/server.local.env . |
  s "mkdir -p /srv/spqr/var /srv/spqr/data && rm -rf /srv/spqr/build && mkdir -p /srv/spqr/build && tar -xzf - -C /srv/spqr/build"
s "cp /srv/spqr/build/deploy/compose.yml /srv/spqr/compose.yml && [ -f /srv/spqr/aqr.env ] || echo 'missing /srv/spqr/aqr.env'"

echo "== images and start"
s "cd /srv/spqr && docker compose build -q && docker compose up -d && docker image prune -f > /dev/null"
s "cd /srv/spqr && sleep 5 && docker compose ps --format '{{.Name}}\t{{.Status}}'"
