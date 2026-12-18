#!/bin/sh
# Copies the coordinator's workers (id, nick, token hash; not revoked, with a
# nick) into the request site, so uploaders sign in there with their Reborn
# worker token. Run as root by reborn-requests-workers.timer. The coordinator
# database is read as its own user and read-only, so no file of it ever ends
# up owned by root.
set -eu
COORD_USER=${COORD_USER:-reborn}
COORD_DIR=${COORD_DIR:-/hdd/reborn}
# Since the coordinator splits its database (queue.db / catalog.db /
# history.db), workers live in queue.db; coordinator.db is then a frozen
# copy of the old single file and must not be read.
if [ -z "${COORD_DB:-}" ]; then
  if [ -f "$COORD_DIR/queue.db" ]; then
    COORD_DB="$COORD_DIR/queue.db"
  else
    COORD_DB="$COORD_DIR/coordinator.db"
  fi
fi
REQ_USER=${REQ_USER:-reborn-requests}
REQ_DB=${REQ_DB:-/var/lib/reborn-requests/requests.db}
APP_DIR=${APP_DIR:-/opt/reborn-requests}

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
chown "root:$REQ_USER" "$tmp"
chmod 640 "$tmp"
runuser -u "$COORD_USER" -- sqlite3 -readonly -json -cmd ".timeout 5000" "$COORD_DB" \
  "SELECT id, nick, token_hash FROM workers WHERE revoked = 0 AND nick IS NOT NULL AND nick <> ''" >"$tmp"
# no rows: sqlite3 prints nothing
[ -s "$tmp" ] || echo '[]' >"$tmp"
runuser -u "$REQ_USER" -- /usr/local/bin/node "$APP_DIR/src/import-workers.ts" "$REQ_DB" "$tmp"
