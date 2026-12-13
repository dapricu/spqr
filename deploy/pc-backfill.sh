#!/bin/sh
# Night job on the owner's PC: fill part of SPQR's history with the PC's own Nodely quota (not shared with the
# server or Lumi), and hand the result to the server. Only Falcon results travel (a few MB); the server adds them
# and skips anything it already has (src/jobs/handoff.ts).
#   From Git Bash, at the repository root:   sh deploy/pc-backfill.sh [MB]      (default 1700 MB of downloads)
# Nodely's free tier allows 2 GB a day per address, reset at 00:00 UTC (01:00 in Spain in winter).
#
# Optional helper: another server of the owner's, with its own address and so its own quota, downloads a second
# batch after this PC's, on what is still missing then. It runs the same program in a one-off Docker container
# (~/spqr-fetch on that server) and touches nothing else there. Set in deploy/server.local.env:
#   SPQR_HELPER=user@host   SPQR_HELPER_KEY=path/to/its/ssh/key
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [ -f deploy/server.local.env ]; then . deploy/server.local.env; fi
: "${SPQR_SERVER:?set SPQR_SERVER=user@host, or that line in deploy/server.local.env}"
KEY="${SPQR_SSH_KEY:-$HOME/.ssh/cabdell_vps}"
MB="${1:-1700}"
s() { ssh -i "$KEY" -o BatchMode=yes -o ServerAliveInterval=60 "$SPQR_SERVER" "$@"; }

STAMP=$(date -u +%Y%m%d-%H%M)
DIR="$ROOT/var/handoff"
mkdir -p "$DIR"
RANGES="$DIR/ranges.json"
OUT="$DIR/handoff-$STAMP.jsonl.gz"

# Send a hand-off file to the server and add it. The running service writes to the same database; a clash stops
# the ingest part way. Each block is saved whole and blocks already saved are skipped, so trying again is safe.
handover() {
  echo "== handing $(du -h "$1" | cut -f1) to the server"
  s 'mkdir -p /srv/spqr/var/handoff' </dev/null
  scp -q -i "$KEY" -o BatchMode=yes "$1" "$SPQR_SERVER:/srv/spqr/var/handoff/"
  i=1
  while [ "$i" -le 12 ]; do
    if s "cd /srv/spqr && docker compose exec -T spqr node dist/src/main.js ingest /app/var/handoff/$(basename "$1")" </dev/null; then return 0; fi
    echo "== ingest attempt $i stopped by a clash, trying again"
    i=$((i + 1))
    sleep 5
  done
  echo "== ingest did not finish: $(basename "$1") stays on the server, run the ingest again by hand"
  return 1
}

# Nightly copy of the server's database to this PC (a few MB). It holds the daily snapshots behind the SPQR index
# chart, which cannot be rebuilt later. A consistent copy is taken while the service runs (SQLite backup API).
# Restore: on the server, `docker compose stop spqr`, gunzip the copy to /srv/spqr/var/aqr.sqlite, delete
# aqr.sqlite-wal and aqr.sqlite-shm, `docker compose start spqr`.
BK="$ROOT/var/backups"
mkdir -p "$BK"
echo "== $(date -u '+%F %T') UTC: copying the server's database"
if s "cd /srv/spqr && docker compose exec -T spqr node -e \"const D=require('better-sqlite3');new D('/app/var/aqr.sqlite',{readonly:true}).backup('/app/var/aqr-backup.sqlite').then(()=>process.exit(0),e=>{console.error(e.message);process.exit(1)})\" && gzip -c var/aqr-backup.sqlite" </dev/null > "$BK/aqr-$STAMP.sqlite.gz.part" \
  && gzip -t "$BK/aqr-$STAMP.sqlite.gz.part"; then
  mv "$BK/aqr-$STAMP.sqlite.gz.part" "$BK/aqr-$STAMP.sqlite.gz"
  echo "== saved $(du -h "$BK/aqr-$STAMP.sqlite.gz" | cut -f1) in var/backups"
  find "$BK" -name 'aqr-*.sqlite.gz' -mtime +14 -delete 2>/dev/null || true
else
  rm -f "$BK/aqr-$STAMP.sqlite.gz.part"
  echo "== WARNING: the database copy failed tonight; the history download goes on"
fi

echo "== $(date -u '+%F %T') UTC: what the server still lacks"
s 'cd /srv/spqr && docker compose exec -T spqr node dist/src/main.js ranges' </dev/null > "$RANGES"

echo "== building the local copy of the program"
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run -s build

echo "== downloading up to $MB MB of history (this PC's quota)"
AQR_DB="$ROOT/var/pc-handoff.sqlite" AQR_COUNT_WIRE_BYTES=1 AQR_RPS=4 AQR_REQUESTS_PER_DAY=120000 AQR_BYTES_PER_DAY=2000000000 \
  node dist/src/main.js fetch "$RANGES" "$OUT" "$MB"
handover "$OUT"

if [ -n "${SPQR_HELPER:-}" ]; then
  HKEY="${SPQR_HELPER_KEY:?set SPQR_HELPER_KEY to the helper server's ssh key}"
  h() { ssh -i "$HKEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ServerAliveInterval=60 "$SPQR_HELPER" "$@"; }
  HNAME="handoff-helper-$(date -u +%Y%m%d-%H%M).jsonl.gz"

  echo "== helper: updating its copy of the program"
  tar -C "$ROOT" -czf - --exclude=./node_modules --exclude=./dist --exclude=./site/dist --exclude=./var \
    --exclude=./public/data --exclude=./.secrets --exclude=./.git --exclude=./test --exclude=./deploy/server.local.env --exclude=./design . |
    h 'rm -rf ~/spqr-fetch/build && mkdir -p ~/spqr-fetch/build ~/spqr-fetch/var && tar -xzf - -C ~/spqr-fetch/build &&
       cd ~/spqr-fetch/build && nice -n 10 docker build -q --target indexer -t spqr-fetch -f deploy/Dockerfile . >/dev/null &&
       docker image prune -f >/dev/null'

  echo "== helper: what the server still lacks now"
  s 'cd /srv/spqr && docker compose exec -T spqr node dist/src/main.js ranges' </dev/null > "$DIR/ranges-helper.json"
  h 'cat > ~/spqr-fetch/var/ranges.json' < "$DIR/ranges-helper.json"

  # Nothing else on the helper uses Nodely, so it may go up to ~1.97 GB (safety share 1.035 of 2 GB, minus the
  # 5% reserve the budget always keeps); a spent quota ends the run with what was fetched.
  echo "== helper: downloading with its own quota"
  h "docker rm -f spqr-fetch >/dev/null 2>&1; docker run -d --name spqr-fetch --cpus 1 --memory 1g --restart no \
       -v \$HOME/spqr-fetch/var:/app/var -e AQR_DB=/app/var/fetch.sqlite -e AQR_COUNT_WIRE_BYTES=1 -e AQR_RPS=4 \
       -e AQR_REQUESTS_PER_DAY=120000 -e AQR_BYTES_PER_DAY=2000000000 -e AQR_SAFETY_SHARE=1.035 \
       spqr-fetch node dist/src/main.js fetch /app/var/ranges.json /app/var/$HNAME 2500 >/dev/null &&
     docker wait spqr-fetch >/dev/null; docker logs spqr-fetch 2>&1 | tail -2; docker rm spqr-fetch >/dev/null" </dev/null
  h "cat ~/spqr-fetch/var/$HNAME" </dev/null > "$DIR/$HNAME"
  handover "$DIR/$HNAME"
  h "find ~/spqr-fetch/var -name 'handoff-*.jsonl.gz' -mtime +14 -delete" </dev/null
fi

s "find /srv/spqr/var/handoff -name 'handoff-*.jsonl.gz' -mtime +14 -delete" </dev/null
# Keep two weeks of local files too.
find "$DIR" -name 'handoff-*.jsonl.gz' -mtime +14 -delete 2>/dev/null || true
echo "== done $(date -u '+%F %T') UTC"
