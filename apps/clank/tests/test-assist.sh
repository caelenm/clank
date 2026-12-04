#!/usr/bin/env bash
# clank's MCP tools for the agent, project detection and mise, against the running test stack:
#   - env_status reports the internet setting and installed packs
#   - pack_request and egress_request become cards; Allow installs or opens, Deny doesn't, and the
#     agent's tool gets the answer
#   - a malformed request file is ignored and removed
#   - detection finds the packs a repo seems to need and the versions it pins; mise is installed
#   - Prepare for offline runs the repo's dependency fetch as a job
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_server() { docker exec "$SERVER" bash -lc "$1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
new_session() { api POST /api/session '{"location":{"directory":"/workspace/local/assist"},"agent":"build","model":{"id":"mock-free","providerID":"clank"}}' | json '(j.data ?? j).id'; }
prompt() { api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$2")" >/dev/null; }
reply() {
  for _ in $(seq 1 60); do
    out=$(api GET "/api/session/$1/message?type=assistant&limit=20&order=asc")
    echo "$out" | grep -q '"done: ' && break
    sleep 1
  done
  echo "$out" | json 'j.data.flatMap(m=>m.content).filter(p=>p.type==="text").map(p=>p.text).join(" ")'
}
wait_request() {
  for _ in $(seq 1 30); do
    r=$(api GET /clank/api/requests | json "JSON.stringify(j.requests.find(r=>r.sessionID==='$1') ?? null)")
    [ "$r" != null ] && break
    sleep 1
  done
  echo "$r"
}
wait_job() { for _ in $(seq 1 120); do st=$(api GET '/clank/api/packs?refresh=0' | json 'j.job?.status ?? "none"'); [ "$st" != running ] && break; sleep 1; done; echo "$st"; }

echo "Setup"
api PUT /clank/api/endpoint '{"name":"Mock","baseURL":"http://llm:11500/v1","models":[{"id":"mock-free"}],"defaultModel":"mock-free"}' >/dev/null
api PUT /clank/api/egress '{"mode":"off"}' >/dev/null
in_server 'clank-pack uninstall hello >/dev/null 2>&1; rm -rf /workspace/local/assist && mkdir -p /workspace/local/assist && cd /workspace/local/assist && git init -q && printf "20.11.1\n" > .nvmrc && printf "{\"name\":\"a\",\"lockfileVersion\":3,\"requires\":true,\"packages\":{\"\":{\"name\":\"a\"}}}\n" > package-lock.json && printf "{\"name\":\"a\"}\n" > package.json && touch hello.txt'

echo "1. env_status"
sid=$(new_session)
prompt "$sid" '#tool clank_env_status {}'
out=$(reply "$sid")
echo "$out" | grep -q '"internet": *"off\|\\"internet\\": \\"off' && pass "reports internet off" || fail "env_status: ${out:0:300}"

echo "2. pack_request: a card, Allow installs"
sid=$(new_session)
prompt "$sid" '#tool clank_pack_request {"id":"hello","reason":"the build needs the hello tool"}'
r=$(wait_request "$sid")
echo "$r" | grep -q '"pack":"hello"' && echo "$r" | grep -q 'the build needs' && pass "the card names the pack, the reason and the session" || fail "request: $r"
api POST "/clank/api/requests/$(echo "$r" | json 'j.id')" '{"decision":"allow"}' >/dev/null
out=$(reply "$sid")
echo "$out" | grep -q "allowed" && pass "the agent hears it was allowed" || fail "tool answer: ${out:0:300}"
st=$(wait_job)
in_server 'hello' | grep -q "hello from a pack" && pass "and the pack is installed ($st)" || fail "pack not installed ($st)"

echo "3. egress_request: Deny keeps it closed"
sid=$(new_session)
prompt "$sid" '#tool clank_egress_request {"host":"www.example.org","reason":"read the docs"}'
r=$(wait_request "$sid")
api POST "/clank/api/requests/$(echo "$r" | json 'j.id')" '{"decision":"deny"}' >/dev/null
out=$(reply "$sid")
echo "$out" | grep -q "denied" && pass "the agent hears no" || fail "tool answer: ${out:0:300}"
code=$(docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 8 http://www.example.org/ 2>/dev/null)
[ "$code" = 403 ] && pass "the host stays closed ($code)" || fail "www.example.org answered $code"
sid=$(new_session)
prompt "$sid" '#tool clank_egress_request {"host":"www.example.org","reason":"read the docs"}'
r=$(wait_request "$sid")
api POST "/clank/api/requests/$(echo "$r" | json 'j.id')" '{"decision":"allow"}' >/dev/null
reply "$sid" >/dev/null
sleep 3
code=$(docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 8 http://www.example.org/ 2>/dev/null)
[ "$code" = 200 ] && pass "Allow opens it ($code)" || fail "after allow: $code"
api DELETE /clank/api/hosts/www.example.org >/dev/null
sleep 3
code=$(docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 8 http://www.example.org/ 2>/dev/null)
[ "$code" = 403 ] && pass "and removing it closes it again" || fail "after remove: $code"

echo "4. Request files are untrusted input"
in_server 'printf "not json" > /config/state/requests/bogus.json; printf "{\"id\":\"abcdef12-x\",\"type\":\"egress\",\"host\":\"10.0.0.1\",\"reason\":\"lan\"}" > /config/state/requests/abcdef12-x.json'
sleep 3
in_server 'test ! -e /config/state/requests/bogus.json && test ! -e /config/state/requests/abcdef12-x.json' && pass "malformed and private-address requests are removed unread" || fail "bad request files left"
[ "$(api GET /clank/api/requests | json 'j.requests.length')" = 0 ] && pass "and show no card" || fail "a card for a bad request"

echo "5. Detection, mise, Prepare for offline"
d=$(api GET "/clank/api/detect?dir=/workspace/local/assist")
echo "$d" | json 'j.versions.map(v=>v.tool+"@"+v.version).join()' | grep -q "node@20.11.1" && pass "the pinned node version" || fail "detect: $d"
echo "$d" | json 'j.prepare.join()' | grep -q "npm ci" && pass "a dependency fetch it knows" || fail "prepare: $d"
in_server 'mise --version' | grep -q 2026 && pass "mise is installed ($(in_server 'mise --version' | head -1))" || fail "no mise"
api POST /clank/api/prepare '{"dir":"/workspace/local/assist"}' >/dev/null
st=$(wait_job)
[ "$st" = done ] && pass "Prepare for offline ran npm ci" || fail "prepare: $st $(api GET '/clank/api/packs?refresh=0' | json 'j.job.log.slice(-5).join(" | ")')"
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/clank/api/detect?dir=/etc")
[ "$code" = 400 ] && pass "detection stays inside the workspace" || fail "detect /etc: $code"

in_server 'clank-pack uninstall hello >/dev/null 2>&1; rm -rf /workspace/local/assist'
echo
[ "$failures" = 0 ] && echo "All assist checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
