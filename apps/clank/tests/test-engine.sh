#!/usr/bin/env bash
# What moving to another opencode release must not change, checked on the finished server image:
# the session database is copied first (server/db-backup.sh), and opencode's experiments stay off but
# for the one clank asks for (patches/0020, server/entrypoint.sh).
#   IMAGE=clank:local bash apps/clank/tests/test-engine.sh
set -u
IMAGE=${IMAGE:-clank:local}
failures=0
check() { if [ "$2" = "$3" ]; then printf '  PASS  %s\n' "$1"; else printf '  FAIL  %s: got "%s", expected "%s"\n' "$1" "$2" "$3"; failures=$((failures + 1)); fi; }
export MSYS_NO_PATHCONV=1

echo "1. The copy from before an upgrade"
out=$(docker run --rm -i --network none --entrypoint sh "$IMAGE" <<'IN'
export CLANK_DB_DIR=/tmp/d CLANK_UPSTREAM=/tmp/up
mkdir -p /tmp/d && cd /tmp/d
rows() { sqlite3 "$1" "select count(*) from s" 2>/dev/null; }
echo tag=v2 > /tmp/up
clank-db-backup >/dev/null; echo "fresh $(ls | tr '\n' ' ')"
rm -f clank-release
sqlite3 opencode-local.db "pragma journal_mode=wal; create table s(x); insert into s values(1),(2)" >/dev/null
clank-db-backup >/dev/null; echo "upgrade $(rows before-upgrade.db)"
sqlite3 opencode-local.db "insert into s values(3)"
clank-db-backup >/dev/null; echo "again $(rows before-upgrade.db)"
clank-db-backup --restore >/dev/null; echo "restore $(rows opencode-local.db) $(rows after-upgrade.db)"
echo tag=v3 > /tmp/up; echo garbage > opencode-local.db
clank-db-backup >/dev/null 2>&1; echo "damaged $? $(rows before-upgrade.db) $(cat opencode-local.db)"
IN
)
got() { printf '%s\n' "$out" | sed -n "s/^$1 //p" | sed 's/ *$//'; }
check "a fresh install has nothing to copy" "$(got fresh)" "clank-release"
check "an upgrade copies what is still in the write-ahead log too" "$(got upgrade)" "2"
check "the next start on the same release keeps that copy" "$(got again)" "2"
check "restoring brings it back and keeps the newer sessions beside it" "$(got restore)" "2 3"
check "a database that can't be copied stops the start and stays as it was" "$(got damaged)" "1 2 garbage"

echo "2. Experiments"
id=$(docker run -d --network none -e OPENCODE_SERVER_PASSWORD=test -e OPENCODE_FLAGS=todo "$IMAGE" serve --port 4096)
for _ in $(seq 60); do docker exec "$id" curl -sf -u opencode:test http://127.0.0.1:4096/api/info >/dev/null 2>&1 && break; sleep 0.5; done
flags=$(docker exec "$id" sh -c 'tr "\0" "\n" < /proc/$(pgrep -f "[c]li/src/index.ts serve" | head -1)/environ | sed -n "s/^OPENCODE_FLAGS=//p"')
check "the image asks for Code Mode, and keeps what the install asks for" "$flags" "full_codemode,todo"
on=$(docker exec -w /opt/clank/opencode/packages/core "$id" bun -e '
const { FlagResolve } = await import("@opencode/core/flag/resolve")
const on = (o) => Object.entries(FlagResolve.resolve({ entries: [], channel: "local", overrides: o })).filter(([, s]) => s.enabled).map(([k]) => k).join(",")
console.log(on("full_codemode,todo") + " " + (on("all,opencode_api").split(",").includes("opencode_api") ? "api" : "no-api"))' 2>&1 | tail -1)
check "nothing else is on, and the agent can't turn on the API that skips permissions" "$on" "todo,full_codemode no-api"
selfcheck=$(docker logs "$id" 2>&1 | grep -cE 'SELFCHECK: (api peers|secrets)|unexpected EOF')
check "the self-check runs to its end" "$selfcheck" "2"
docker rm -f "$id" >/dev/null

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
