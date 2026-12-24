#!/bin/sh
# Before the first start with another opencode release: copies the session database next to itself.
# opencode migrates it on start, one way only, so this copy is the way back (docs/recovery.md).
# One copy is kept: the one from before the newest upgrade.
#
#   clank-db-backup            copy if the release changed (server/entrypoint.sh runs this)
#   clank-db-backup --restore  put the copy back, for the release it came from
set -eu
data=${CLANK_DB_DIR:-/config/data/opencode}
db=$data/opencode-local.db
copy=$data/before-upgrade.db
mark=$data/clank-release
now=$(sed -n 's/^tag=//p' "${CLANK_UPSTREAM:-/opt/clank/UPSTREAM}")

if [ "${1:-}" = --restore ]; then
  [ -f "$copy" ] || { echo "clank: there is no copy from before an upgrade" >&2; exit 1; }
  # Kept, not deleted: sessions since the upgrade are only in here.
  for f in db db-wal db-shm; do [ ! -f "$data/opencode-local.$f" ] || mv -f "$data/opencode-local.$f" "$data/after-upgrade.$f"; done
  cp "$copy" "$db.tmp" && mv -f "$db.tmp" "$db"
  cat "$copy.release" > "$mark"
  echo "clank: restored the sessions from before the upgrade (opencode $(cat "$mark")); the newer ones are in $data/after-upgrade.db"
  exit 0
fi

was=$(cat "$mark" 2>/dev/null || echo "v2.4.1 or older")
if [ -f "$db" ] && [ "$was" != "$now" ]; then
  echo "clank: opencode $was -> $now: copying the session database first"
  rm -f "$copy.tmp"
  # sqlite's own backup: it includes what is still in the write-ahead log.
  if ! sqlite3 "$db" ".timeout 10000" ".backup '$copy.tmp'" || [ "$(sqlite3 "$copy.tmp" 'pragma quick_check' 2>&1 | head -1)" != ok ]; then
    rm -f "$copy.tmp"
    echo "clank: could not copy $db, so nothing was upgraded. Usually the disk is full: free some space and start again." >&2
    exit 1
  fi
  chmod 600 "$copy.tmp"
  mv -f "$copy.tmp" "$copy"
  printf '%s\n' "$was" > "$copy.release"
fi
mkdir -p "$data"
printf '%s\n' "$now" > "$mark"
