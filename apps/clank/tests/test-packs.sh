#!/usr/bin/env bash
# Packs, against the running test stack (dev/test-stack.sh up), with the fixture packs in
# tests/fixtures/packs and their download served by the fake web (www.example.org):
#   - with internet off the download host is closed; the install opens it, then closes it again
#   - the shim works in the agent's next shell; the lock file records the version and sha256
#   - a bad checksum fails cleanly: nothing unpacked, nothing installed, no shim
#   - Registries only opens the registries and nothing else; doctor runs the pack's checks
#   - uninstall leaves nothing behind
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL/clank/api/$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_server() { docker exec "$SERVER" bash -lc "$1"; }
code_from_server() { docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$1" 2>/dev/null; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
wait_job() {
  for _ in $(seq 1 120); do
    st=$(api GET 'packs?refresh=0' | json 'j.job?.status ?? "none"')
    [ "$st" != running ] && break
    sleep 1
  done
  echo "$st"
}

echo "Setup: internet off, no packs"
api PUT egress '{"mode":"off"}' >/dev/null
in_server 'clank-pack uninstall hello >/dev/null 2>&1; true'
sleep 2

echo "1. The download host is closed with internet off"
code=$(code_from_server http://www.example.org/packs/hello-1.0.tar.gz)
[ "$code" = 403 ] && pass "www.example.org refused ($code)" || fail "www.example.org answered $code"

echo "2. Install, through the install window"
api POST packs/hello/install '{"keepHosts":false}' >/dev/null
sleep 1
window=$(api GET 'packs?refresh=0' | json 'j.window.join(",")')
[ "$window" = www.example.org ] && pass "the window is open while it installs ($window)" || fail "window: '$window'"
st=$(wait_job)
[ "$st" = done ] && pass "installed" || { fail "install: $st"; api GET 'packs?refresh=0' | json 'j.job.log.join("\n")'; }
[ -z "$(api GET 'packs?refresh=0' | json 'j.window.join(",")')" ] && pass "the window closed" || fail "the window is still open"
sleep 2
code=$(code_from_server http://www.example.org/packs/hello-1.0.tar.gz)
[ "$code" = 403 ] && pass "and the host is refused again ($code)" || fail "www.example.org answered $code after the install"
out=$(in_server 'hello')
echo "$out" | grep -q "hello from a pack: installed in /opt/packages/packs/hello/1.0.0" && pass "the shim runs in the next shell: $out" || fail "shim: $out"
in_server 'test -f /opt/packages/packs/hello/1.0.0/built.txt' && pass "the run step ran" || fail "built.txt missing"
lock=$(in_server 'cat /opt/packages/packs/lock.json')
echo "$lock" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const l=JSON.parse(s).packs.hello;process.exit(l&&l.version==='1.0.0'&&/^[0-9a-f]{64}$/.test(l.fetched[0].sha256)&&l.bin[0]==='hello'?0:1)})" \
  && pass "lock.json records the version, the download's sha256 and the command" || fail "lock: $lock"
inst=$(api GET packs | json 'j.packs.find(p=>p.id==="hello").installed?.version')
[ "$inst" = 1.0.0 ] && pass "Settings shows it installed" || fail "installed: $inst"

echo "3. A bad checksum fails cleanly"
api POST packs/hello-bad/install >/dev/null
st=$(wait_job)
err=$(api GET 'packs?refresh=0' | json 'j.job.error')
[ "$st" = failed ] && echo "$err" | grep -q "checksum mismatch" && pass "refused: $err" || fail "bad pack: $st $err"
in_server 'test ! -e /opt/packages/packs/hello-bad/1.0.0/bin' && pass "nothing unpacked" || fail "hello-bad left files"
in_server 'grep -q hello-bad /opt/packages/packs/lock.json' && fail "hello-bad is in the lock file" || pass "not in the lock file"
[ -z "$(api GET 'packs?refresh=0' | json 'j.window.join(",")')" ] && pass "the window closed after the failure too" || fail "window left open"

echo "4. Registries only"
api PUT egress '{"mode":"registries"}' >/dev/null
sleep 3
rules=$(docker exec ${P}_egress_1 cat /etc/clank-egress/rules.conf)
echo "$rules" | grep -q "registries dstdomain.*pypi.org.*www.example.org" && pass "registries open, with the installed pack's own" || fail "rules: $(echo "$rules" | grep registries)"
code=$(code_from_server http://example.com/)
[ "$code" = 403 ] && pass "the rest of the web stays closed ($code)" || fail "example.com answered $code"
api PUT egress '{"mode":"off"}' >/dev/null

echo "5. Doctor"
doc=$(api GET doctor)
echo "$doc" | json 'j.rows.find(r=>r.id==="pack-hello").status' | grep -q ok && pass "the pack's checks pass" || fail "doctor: $(echo "$doc" | json 'JSON.stringify(j.rows.find(r=>r.id==="pack-hello"))')"
echo "$doc" | json 'j.rows.find(r=>r.id==="host-hello-kvm")?.status' | grep -Eq 'ok|warn' && pass "the optional host action is reported" || fail "host action row missing"
echo "$doc" | json 'j.rows.find(r=>r.id==="egress").denials.length' | grep -Eq '^[1-9]' && pass "recent refusals are listed (from Squid's log)" || fail "no denials listed"

echo "6. Uninstall"
api DELETE packs/hello >/dev/null
st=$(wait_job)
in_server 'test ! -e /opt/packages/packs/hello && test ! -e /opt/packages/bin/hello && ! grep -q "\"hello\"" /opt/packages/packs/lock.json' && pass "folder, shim and lock entry gone ($st)" || fail "uninstall left something ($st)"

echo
[ "$failures" = 0 ] && echo "All pack checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
