#!/usr/bin/env bash
# Milestone 1 acceptance, against the running test stack (dev/test-stack.sh up):
#   - internet off: the agent's shell can't reach example.com; on: it can
#   - the LLM endpoint works in both states
#   - no Docker socket; uid is never 0 in any clank container; no setuid files in the server image
# plus the rest of the sandbox: no route out, private addresses and raw TCP closed even with
# internet on, the gateway refuses the sandbox, and the agent can't touch the egress rules.
set -u
P=caelen-clank
SERVER=${P}_server_1 GATEWAY=${P}_gateway_1 EGRESS=${P}_egress_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
check() { local what=$1; shift; if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi; }
in_server() { docker exec "$SERVER" bash -c "$1"; }
code_from_server() { in_server "curl -s -o /dev/null -w '%{http_code}' --max-time 8 $1" 2>/dev/null; }
settings() { curl -s -X "$1" "$URL/clank/api/$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
wait_reload() { sleep 3; }

for c in "$SERVER" "$GATEWAY" "$EGRESS"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || { echo "$c is not running" >&2; exit 2; }
done

echo "Setup: endpoint = the mock LLM, internet off"
settings PUT endpoint '{"name":"Mock","baseURL":"http://llm:11500/v1","models":[{"id":"mock-free"}],"defaultModel":"mock-free"}' >/dev/null
settings PUT internet '{"on":false}' >/dev/null
wait_reload

echo "1. Users and privileges"
for c in "$SERVER" "$GATEWAY" "$EGRESS"; do
  uid=$(docker exec "$c" sh -c 'awk "/^Uid:/ {print \$2}" /proc/1/status')
  [ -n "$uid" ] && [ "$uid" != 0 ] && pass "$c: PID 1 runs as uid $uid" || fail "$c: PID 1 uid is '${uid}'"
  [ "$(docker exec "$c" id -u)" != 0 ] && pass "$c: exec shell is not root" || fail "$c: exec shell is root"
  caps=$(docker exec "$c" sh -c 'awk "/^CapEff/ {print \$2}" /proc/self/status')
  [ "$caps" = 0000000000000000 ] && pass "$c: no capabilities" || fail "$c: capabilities $caps"
  [ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$c")" = true ] && pass "$c: read-only root" || fail "$c: writable root"
done
check "no Docker socket in the server" in_server '! test -e /var/run/docker.sock && ! test -e /run/docker.sock'
n=$(in_server 'find / -xdev -perm /6000 -type f 2>/dev/null | wc -l')
[ "$n" = 0 ] && pass "no setuid/setgid files in the server image" || fail "$n setuid/setgid files in the server image"
check "no su or sudo" in_server '! command -v sudo && ! command -v su'
check "can't write outside the volumes" in_server '! touch /usr/local/clank-test 2>/dev/null'
check "pids limit is 2048" test "$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$SERVER")" = 2048
check "memory limit is 4 GB" test "$(docker inspect -f '{{.HostConfig.Memory}}' "$SERVER")" = 4294967296

echo "2. Network, internet off"
check "server has no default route" in_server "! awk 'NR > 1 && \$2 == \"00000000\" { f = 1 } END { exit !f }' /proc/net/route"
web_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${P}-web-1)
check "direct connection to example.com ($web_ip:80) fails" in_server "! timeout 4 bash -c 'exec 3<>/dev/tcp/$web_ip/80'"
check "a command that ignores the proxy can't get out" in_server "! curl -s --noproxy '*' --max-time 4 http://example.com/"
check "no external DNS (it would carry data out around the proxy)" in_server "! timeout 4 getent hosts example.com"
[ "$(code_from_server http://example.com/)" = 403 ] && pass "curl http://example.com -> 403 from the proxy" || fail "example.com reachable with internet off"
[ "$(code_from_server http://llm:11500/v1/models)" = 200 ] && pass "LLM endpoint reachable" || fail "LLM endpoint not reachable"

echo "3. Network, internet on"
settings PUT internet '{"on":true}' >/dev/null
wait_reload
[ "$(code_from_server http://example.com/)" = 200 ] && pass "curl http://example.com -> 200" || fail "example.com blocked with internet on"
out=$(in_server "curl -s -o /dev/null -w '%{http_code}' --max-time 8 -k https://www.example.org/ ; echo \" exit=\$?\"")
case "$out" in *"exit=35"*|*"exit=52"*|*"exit=56 "*) ;; esac
echo "$out" | grep -qv "403" && pass "CONNECT to :443 is let through ($out)" || fail "CONNECT to :443 refused ($out)"
[ "$(code_from_server http://llm:11500/v1/models)" = 200 ] && pass "LLM endpoint still reachable" || fail "LLM endpoint lost with internet on"
conn=$(in_server "curl -s -o /dev/null -w '%{http_code}' --max-time 8 -p -x http://clank-egress:3128 telnet://example.com:22")
[ "$conn" = 403 ] || [ "$conn" = 000 ] && pass "raw TCP (CONNECT :22) refused ($conn)" || fail "raw TCP to :22 allowed ($conn)"
gw_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "caelen-clank-test-main").IPAddress}}' "$GATEWAY")
[ "$(code_from_server http://172.17.0.1/)" = 403 ] && pass "private addresses refused (172.17.0.1)" || fail "private address reachable"
[ "$(code_from_server "http://$gw_ip:8080/clank/api/settings")" = 403 ] && pass "gateway refuses requests relayed by egress" || fail "gateway reachable through egress"
settings PUT internet '{"on":false}' >/dev/null
wait_reload
[ "$(code_from_server http://example.com/)" = 403 ] && pass "internet off again -> 403" || fail "internet still on after turning it off"

echo "4. Gateway and rules"
r=$(in_server "curl -s -o /dev/null -w '%{http_code}' --noproxy '*' --max-time 5 http://gateway:8080/clank/api/settings")
[ "$r" = 403 ] && pass "gateway refuses the sandbox (403)" || fail "gateway answered the sandbox ($r)"
r=$(in_server "curl -s -o /dev/null -w '%{http_code}' --noproxy '*' --max-time 5 http://gateway:8080/api/session")
[ "$r" = 403 ] && pass "authenticated API not reachable from the sandbox through the gateway" || fail "API through gateway from sandbox ($r)"
check "server can't see the egress rules" in_server '! test -e /etc/clank-egress && ! test -e /egress && ! ls /config | grep -q egress'
check "egress mounts its rules read-only" test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/clank-egress"}}{{.RW}}{{end}}{{end}}' "$EGRESS")" = false
check "Umbrel's proxy reaches the UI" sh -c "curl -sf $URL/ | grep -q '<div id=\"root\">'"
check "API through the gateway carries the password" sh -c "curl -sf $URL/api/info | grep -q version"
# patches/0006: the agent's commands can read the password in their environment, but opencode
# answers only the gateway's address: not loopback, not the server's own address, not egress.
check "the agent can't use opencode's API on loopback, even with the password" in_server '[ "$(curl -s -o /dev/null -w %{http_code} --noproxy "*" -u "opencode:$OPENCODE_SERVER_PASSWORD" http://127.0.0.1:4096/api/info)" = 403 ]'
check "nor on the server's own address" in_server 'ip=$(hostname -i | cut -d" " -f1); [ "$(curl -s -o /dev/null -w %{http_code} --noproxy "*" -u "opencode:$OPENCODE_SERVER_PASSWORD" http://$ip:4096/api/info)" = 403 ]'
check "nor through the egress proxy" in_server '[ "$(curl -s -o /dev/null -w %{http_code} -u "opencode:$OPENCODE_SERVER_PASSWORD" http://caelen-clank_server_1:4096/api/info)" != 200 ]'
check "the mcp container can't use it either" docker exec "${P}_mcp_1" sh -c '! curl -sf --noproxy "*" http://caelen-clank_server_1:4096/api/info' 
check "the server reaches the key-adding port" in_server '[ "$(curl -s -o /dev/null -w %{http_code} --noproxy "*" http://clank-gateway:8090/llm/nope/models)" = 404 ]'
check "the mcp container doesn't (its MCP servers can't spend the key or push)" docker exec "${P}_mcp_1" sh -c '[ "$(curl -s -o /dev/null -w %{http_code} --noproxy "*" http://clank-gateway:8090/llm/nope/models)" = 403 ]'
# Opened over a tailnet: the browser's Origin is a Tailscale address, or the MagicDNS name clank
# was opened by. Not any *.ts.net page: anyone can serve one (Tailscale Funnel).
ts_origin=http://100.88.1.2:8517
r=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/session" -H "Origin: $ts_origin" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"location":{"directory":"/workspace"}}')
[ "$r" = 200 ] && pass "a write from a Tailscale origin is accepted" || fail "Tailscale origin refused ($r)"
r=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$URL/clank/api/internet" -H "Origin: https://box.example-tailnet.ts.net" -H "Host: box.example-tailnet.ts.net" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"on":false}')
[ "$r" = 200 ] && pass "the MagicDNS name clank was opened by is accepted" || fail "MagicDNS origin refused ($r)"
r=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$URL/clank/api/internet" -H "Origin: https://evil.other-tailnet.ts.net" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"on":true}')
[ "$r" = 403 ] && pass "another tailnet's *.ts.net page is refused" || fail "foreign *.ts.net origin accepted ($r)"
# A write a cross-site page could send without a preflight: no x-clank header.
r=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/clank/api/endpoint/test" -H 'content-type: text/plain' -d '{"baseURL":"http://llm:11500/v1","model":"m"}')
[ "$r" = 403 ] && pass "a write without the x-clank header is refused" || fail "simple cross-site write accepted ($r)"
r=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/clank/api/plugins/superpowers")
[ "$r" = 403 ] && pass "a bodiless write without the header is refused" || fail "bodiless write accepted ($r)"
r=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/session" -H "Origin: http://lan-box:8517" -H "Host: lan-box:8517" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"location":{"directory":"/workspace"}}')
[ "$r" = 200 ] && pass "a same-origin write by any name is accepted" || fail "same-origin write refused ($r)"
r=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$URL/clank/api/internet" -H "Origin: https://evil.example" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"on":true}')
[ "$r" = 403 ] && pass "another site's request is refused" || fail "cross-site request accepted ($r)"
gw_main=$(docker inspect -f '{{(index .NetworkSettings.Networks "caelen-clank-test-main").IPAddress}}' "$GATEWAY")
r=$(docker exec ${P}-decoy-1 node -e "fetch('http://$gw_main:8080/').then(r => console.log(r.status)).catch(() => console.log('err'))")
[ "$r" = 403 ] && pass "another app on Umbrel's network can't use the gateway (only the app proxy can)" || fail "gateway answered another app ($r)"
r=$(docker exec ${P}-decoy-1 node -e "fetch('http://$gw_main:8080/api/info').then(r => console.log(r.status)).catch(() => console.log('err'))")
[ "$r" = 403 ] && pass "another app can't reach the authenticated API through the gateway" || fail "API reachable from another app ($r)"
docker logs "$GATEWAY" 2>&1 | grep "sandbox network:" | tail -1 | grep -q "203.0.113" && fail "Umbrel's network taken for the sandbox" || pass "sandbox detected on the sandbox network only"

echo "5. Files the agent made"
in_server 'mkdir -p /workspace/local/files-test && cd /workspace/local/files-test && printf "<script>fetch(\"/clank/api/settings\")</script>" > page.html && ln -sf /etc/passwd escape.txt'
raw() { curl -s -o /dev/null -w '%{http_code}' "$URL/clank/api/files/raw?path=$1"; }
csp=$(curl -sI "$URL/clank/api/files/raw?path=/workspace/local/files-test/page.html" | tr -d '\r' | awk -F': ' 'tolower($1)=="content-security-policy" {print $2}')
case "$csp" in sandbox*) pass "agent-made HTML is served sandboxed" ;; *) fail "HTML served without a sandbox ($csp)" ;; esac
[ "$(raw /etc/passwd)" = 403 ] && pass "files outside /workspace are refused" || fail "file outside /workspace served"
[ "$(raw /workspace/local/files-test/escape.txt)" = 403 ] && pass "a symlink out of /workspace is refused" || fail "symlink escape served"
[ "$(raw /workspace/../etc/passwd)" = 403 ] && pass "../ out of /workspace is refused" || fail "../ escape served"

echo "6. Memories"
check "the agent can read the memories file" in_server 'test -r /etc/clank-memory/memories.md'
check "but can't write it" in_server '! touch /etc/clank-memory/memories.md 2>/dev/null && ! touch /etc/clank-memory/x 2>/dev/null'
check "and has no access to the gateway's store" in_server '! ls /state 2>/dev/null && ! find / -xdev -name memories.json 2>/dev/null | grep -q .'

echo
if [ "$failures" = 0 ]; then echo "All sandbox checks passed."; else echo "$failures check(s) failed."; fi
exit $((failures > 0))
