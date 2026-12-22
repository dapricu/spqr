#!/bin/sh
# Night job on the owner's PC: a copy of SPQR's database from the server (a few MB), keeping the last 14. It holds
# the daily figures that cannot be rebuilt later. (The history hand-off of deploy/pc-backfill.sh is no longer needed:
# the history has been complete since 15 Dec 2026.)
#   From Git Bash, at the repository root:   sh deploy/pc-backup.sh
# Restore: on the server, `docker compose stop spqr`, gunzip the copy to /srv/spqr/var/aqr.sqlite, delete
# aqr.sqlite-wal and aqr.sqlite-shm, `docker compose start spqr`.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [ -f deploy/server.local.env ]; then . deploy/server.local.env; fi
: "${SPQR_SERVER:?set SPQR_SERVER=user@host, or that line in deploy/server.local.env}"
KEY="${SPQR_SSH_KEY:-$HOME/.ssh/cabdell_vps}"
KEEP=14
s() { ssh -i "$KEY" -o BatchMode=yes -o ServerAliveInterval=60 "$SPQR_SERVER" "$@"; }

STAMP=$(date -u +%Y%m%d-%H%M)
BK="$ROOT/var/backups"
mkdir -p "$BK"
echo "== $(date -u '+%F %T') UTC: copying the server's database"
# A consistent copy while the service runs (SQLite backup API), compressed on the server.
if s "cd /srv/spqr && docker compose exec -T spqr node -e \"const D=require('better-sqlite3');new D('/app/var/aqr.sqlite',{readonly:true}).backup('/app/var/aqr-backup.sqlite').then(()=>process.exit(0),e=>{console.error(e.message);process.exit(1)})\" && gzip -c var/aqr-backup.sqlite" </dev/null > "$BK/aqr-$STAMP.sqlite.gz.part" \
  && gzip -t "$BK/aqr-$STAMP.sqlite.gz.part"; then
  mv "$BK/aqr-$STAMP.sqlite.gz.part" "$BK/aqr-$STAMP.sqlite.gz"
  echo "== saved $(du -h "$BK/aqr-$STAMP.sqlite.gz" | cut -f1) in var/backups"
  # Only the newest KEEP copies stay.
  ls -1t "$BK"/aqr-*.sqlite.gz | tail -n +$((KEEP + 1)) | while read -r f; do rm -f "$f"; done
else
  rm -f "$BK/aqr-$STAMP.sqlite.gz.part"
  echo "== WARNING: the database copy failed tonight"
  exit 1
fi
echo "== done $(date -u '+%F %T') UTC"
