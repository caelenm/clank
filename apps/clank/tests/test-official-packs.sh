#!/usr/bin/env bash
# The official packs, installed for real through the install window (needs internet: CI, or a
# machine whose Docker can reach the pack hosts), then their doctor checks. Already-installed
# packs (a CI cache of data/packages) are only checked.
#   PACKS="java-21 chromium android" apps/clank/tests/test-official-packs.sh
set -u
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
SERVER=caelen-clank_server_1
PACKS=${PACKS:-java-21 chromium android}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL/clank/api/$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }

api PUT egress '{"mode":"off"}' >/dev/null
for id in $PACKS; do
  echo "== $id"
  installed=$(api GET packs | json "j.packs.find(p=>p.id==='$id')?.installed?.version ?? ''")
  if [ -z "$installed" ]; then
    api POST "packs/$id/install" >/dev/null
    for _ in $(seq 1 360); do
      st=$(api GET 'packs?refresh=0' | json 'j.job?.status ?? "none"')
      [ "$st" != running ] && break
      sleep 5
    done
    [ "$st" = done ] && pass "installed with internet off, through the install window" || { fail "install: $st"; api GET 'packs?refresh=0' | json 'j.job.log.slice(-15).join("\n")'; continue; }
  else
    pass "already installed ($installed)"
  fi
  doc=$(docker exec "$SERVER" clank-pack doctor --json | tail -1)
  echo "$doc" | json "JSON.stringify(j.packs.find(p=>p.id==='$id').checks.filter(c=>!c.ok))" | grep -q '^\[\]$' \
    && pass "doctor checks pass" || fail "doctor: $(echo "$doc" | json "JSON.stringify(j.packs.find(p=>p.id==='$id'))")"
done

if echo "$PACKS" | grep -q chromium; then
  out=$(docker exec "$SERVER" bash -lc 'chromium --headless --no-sandbox --disable-gpu --dump-dom "data:text/html,<p id=x>rendered</p>"' 2>/dev/null)
  echo "$out" | grep -q 'id="x">rendered' && pass "chromium renders a page" || fail "chromium: ${out:0:200}"
fi
if echo "$PACKS" | grep -q java-21; then
  out=$(docker exec "$SERVER" bash -lc 'cd /tmp && printf "class H{public static void main(String[] a){System.out.println(\"hi from java\");}}" > H.java && javac H.java && java H')
  [ "$out" = "hi from java" ] && pass "javac and java work" || fail "java: $out"
fi

echo
[ "$failures" = 0 ] && echo "All official pack checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
