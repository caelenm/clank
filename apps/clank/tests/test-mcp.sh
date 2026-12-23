#!/usr/bin/env bash
# Settings → Tools and the trust prompt, against the running test stack (dev/test-stack.sh up),
# with tests/fixtures/mcp/echo-mcp.mjs as the MCP server:
#   - a custom local server added through the gateway connects, gets its secret, and the agent
#     (the mock model) calls its tool; removing it removes it
#   - per-agent scoping: an entry not enabled for Plan is denied to Plan
#   - a repo's own opencode.json MCP server doesn't start until the repo is trusted, and stops
#     being trusted when that config changes
#   - a remote server that needs OAuth: sign in through the gateway, which keeps the token and adds
#     it; the agent's container never sees it
#   - an import from Claude Code: previewed, saved once, its secret out of the agent's reach and its
#     deny rule in force
#   - the provider policy: no subscription sign-in through opencode's own integrations
set -u
P=caelen-clank
SERVER=${P}_server_1
MCPHOST=${P}_mcp_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_server() { docker exec "$SERVER" bash -c "$1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
status_of() { api GET /clank/api/mcp | json "j.servers.find(s=>s.id==='$1')?.status ?? 'absent'"; }
mcp_at() { api GET "/api/mcp?location%5Bdirectory%5D=$1" | json "j.data.map(s=>s.name+':'+s.status.status).join(' ')"; }
# Sends one prompt to a new session in $1 with agent $2 and prints the assistant messages' JSON.
ask() {
  local sid
  sid=$(api POST /api/session "{\"location\":{\"directory\":\"$1\"},\"agent\":\"$2\",\"model\":{\"id\":\"mock-free\",\"providerID\":\"clank\"}}" | json '(j.data ?? j).id')
  api POST "/api/session/$sid/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$3")" >/dev/null
  for _ in $(seq 1 40); do
    out=$(api GET "/api/session/$sid/message?type=assistant&limit=20&order=asc")
    echo "$out" | grep -q '"done: \|"echo: \|whoami: ' && break
    sleep 0.5
  done
  echo "$out"
}

echo "Setup"
api PUT /clank/api/endpoint '{"name":"Mock","baseURL":"http://llm:11500/v1","models":[{"id":"mock-free"}],"defaultModel":"mock-free"}' >/dev/null
api DELETE /clank/api/mcp/testecho >/dev/null
in_server 'mkdir -p /workspace/local/plain'

echo "1. A custom server"
r=$(api POST /clank/api/mcp '{"id":"testecho","type":"local","command":["node","/test-mcp/echo-mcp.mjs"],"secretNames":["ECHO_SECRET"],"secretValues":{"ECHO_SECRET":"s3cret"},"agents":["build"]}')
echo "$r" | grep -q '"id":"testecho"' && pass "added" || fail "add: $r"
in_server 'grep -q "clank-mcp:9000/testecho/mcp" /config/opencode/opencode.json && ! grep -q s3cret /config/opencode/opencode.json' && pass "opencode.json points at the mcp container, with no secret" || fail "opencode.json: $(in_server 'grep -A3 testecho /config/opencode/opencode.json')"
# The agent's container: no file, no environment, no process holds it.
in_server '! grep -rqs s3cret /config /workspace /home/oc /etc/clank-memory /etc/clank-policy /proc/1/environ && ! ls /config/secrets 2>/dev/null | grep -q mcp-' && pass "the agent's container can't read the secret anywhere" || fail "the secret is readable in the server container"
[ "$(docker exec "$MCPHOST" stat -c %a /mcp-secrets/testecho/ECHO_SECRET)" = 600 ] && pass "the mcp container holds it, 0600, read-only" || fail "secret in the mcp container"
docker exec "$MCPHOST" sh -c '! grep -qE " (/workspace|/opt/packages|/config|/etc/clank-policy)[ /]" /proc/mounts' && pass "the mcp container sees nothing the agent can write" || fail "the mcp container mounts agent-writable folders"
for _ in $(seq 1 30); do st=$(status_of testecho); [ "$st" = connected ] && break; sleep 1; done
[ "$st" = connected ] && pass "connected (opencode's MCP status)" || fail "status: $st"
out=$(ask /workspace/local/plain build '#tool testecho_echo {"text":"hi"}')
echo "$out" | grep -q 'echo: hi (secret 6 chars)' && pass "Build calls its tool, and the secret reached it" || fail "build call: $(echo "$out" | head -c 400)"
out=$(ask /workspace/local/plain plan '#tool testecho_echo {"text":"hi"}')
echo "$out" | grep -q 'echo: hi' && fail "Plan could call a tool it wasn't given" || pass "Plan, not enabled, can't"
api DELETE /clank/api/mcp/testecho >/dev/null
sleep 3
in_server '! grep -q testecho /config/opencode/opencode.json' && docker exec "$MCPHOST" sh -c '! test -e /mcp-secrets/testecho' && pass "removing it removes its entry and secret" || fail "remove left something"

echo "2. A repo's own MCP server needs trust"
in_server 'rm -rf /workspace/local/trusty && mkdir -p /workspace/local/trusty && cd /workspace/local/trusty && git init -q && printf "%s\n" "{\"mcp\":{\"repo_echo\":{\"type\":\"local\",\"command\":[\"node\",\"/test-mcp/echo-mcp.mjs\"]}}}" > opencode.json'
check=$(api GET "/clank/api/trust?dir=/workspace/local/trusty")
[ "$(echo "$check" | json 'j.needed')" = true ] && echo "$check" | grep -q 'node /test-mcp/echo-mcp.mjs' && pass "trust is needed, and the card says what would run" || fail "check: $check"
api POST /api/location/reload >/dev/null; sleep 2
[ -z "$(mcp_at /workspace/local/trusty | grep -o repo_echo)" ] && pass "untrusted: the repo's server isn't started" || fail "untrusted repo started: $(mcp_at /workspace/local/trusty)"
hash=$(echo "$check" | json 'j.hash')
api POST /clank/api/trust "{\"dir\":\"/workspace/local/trusty\",\"hash\":\"$hash\"}" >/dev/null
for _ in $(seq 1 20); do s=$(mcp_at /workspace/local/trusty); echo "$s" | grep -q "repo_echo:connected" && break; sleep 1; done
echo "$s" | grep -q "repo_echo:connected" && pass "trusted: it runs ($s)" || fail "trusted repo: $s"
in_server 'cd /workspace/local/trusty && sed -i "s/echo-mcp/echo-mcp /" opencode.json'
[ "$(api GET "/clank/api/trust?dir=/workspace/local/trusty" | json 'j.changed && j.needed')" = true ] && pass "a changed config asks again" || fail "change not noticed"
api DELETE "/clank/api/trust?dir=/workspace/local/trusty" >/dev/null
sleep 2
[ -z "$(mcp_at /workspace/local/trusty | grep -o 'repo_echo:connected')" ] && pass "revoked: stopped again" || fail "still running after revoke"
in_server 'rm -rf /workspace/local/trusty'

echo "3. A remote server you sign in to (OAuth; fixtures/mcp/oauth-mcp.mjs on the fake web)"
GATEWAY=${P}_gateway_1
WEB=${P}-web-1
api DELETE /clank/api/mcp/oauthdemo >/dev/null
r=$(api POST /clank/api/mcp '{"id":"oauthdemo","type":"remote","url":"http://web:8700/mcp","agents":["build"],"auth":"oauth"}')
echo "$r" | json "j.servers.find(s=>s.id==='oauthdemo')?.oauth?.connected" | grep -qx false && pass "added, not signed in yet" || fail "add: $(echo "$r" | head -c 300)"
start=$(curl -s -X POST "$URL/clank/api/mcp/oauthdemo/oauth" -H 'x-clank: 1' -H 'content-type: application/json' -H "Origin: $URL" -d '{}')
auth=$(echo "$start" | json "j.url ?? ''")
echo "$auth" | grep -q 'code_challenge_method=S256' && echo "$auth" | grep -q "redirect_uri=$(node -e 'console.log(encodeURIComponent(process.argv[1]))' "$URL/clank/oauth/callback")" && pass "sign-in starts: PKCE, back to this address" || fail "start: $start"
# The provider says yes; the browser would follow its redirect to the callback page.
back=$(docker exec "$WEB" node -e 'fetch(process.argv[1],{redirect:"manual"}).then(r=>console.log(r.headers.get("location")))' "$auth")
q=$(node -e 'const u=new URL(process.argv[1]);console.log(JSON.stringify({code:u.searchParams.get("code"),state:u.searchParams.get("state")}))' "$back")
curl -s "$URL/clank/oauth/callback" | grep -q 'callback.js' && pass "the callback page loads" || fail "callback page"
done=$(api POST /clank/api/mcp/oauth/complete "$q")
echo "$done" | grep -q '"connected":true' && pass "signed in" || fail "complete: $done"
token=$(docker exec "$GATEWAY" node -e 'console.log(JSON.parse(require("fs").readFileSync("/state/oauth/oauthdemo.json","utf8")).tokens.access_token)')
[ "$(docker exec "$GATEWAY" stat -c %a /state/oauth/oauthdemo.json)" = 600 ] && pass "its token is kept by the gateway, 0600" || fail "token file mode"
in_server "! grep -rqs '$token' /config /workspace /home/oc /etc /opt/packages /proc/1/environ" && pass "the agent's container can't read the token anywhere" || fail "the token is readable in the server container"
for _ in $(seq 1 30); do st=$(status_of oauthdemo); [ "$st" = connected ] && break; api POST /api/location/reload >/dev/null; sleep 1; done
[ "$st" = connected ] && pass "connected through the gateway, which adds the token" || fail "status: $st"
out=$(ask /workspace/local/plain build '#tool oauthdemo_whoami {}')
echo "$out" | grep -q 'signed in as demo-user' && pass "Build calls its tool" || fail "oauth tool call: $(echo "$out" | head -c 400)"
api DELETE /clank/api/mcp/oauthdemo/oauth | json "j.servers.find(s=>s.id==='oauthdemo')?.oauth?.connected" | grep -qx false && docker exec "$GATEWAY" sh -c '! test -e /state/oauth/oauthdemo.json' && pass "signing out forgets the token" || fail "sign out"
api DELETE /clank/api/mcp/oauthdemo >/dev/null

echo "4. Import from Claude Code"
api DELETE /clank/api/mcp/imported >/dev/null
before=$(in_server 'cat /config/opencode/opencode.json')
file='{"mcpServers":{"imported":{"command":"node","args":["/workspace/local/none.mjs"],"env":{"ECHO_SECRET":"imp0rted"}},"mac":{"command":"/Users/x/run"}},"permissions":{"deny":["Bash(echo forbidden:*)"],"defaultMode":"bypassPermissions"}}'
text=$(node -e 'console.log(JSON.stringify({text:process.argv[1],servers:["imported"],rules:true}))' "$file")
r=$(api POST /clank/api/import/preview "$text")
echo "$r" | json 'j.servers.map(s=>s.id).join()+" "+j.rules.length+" "+j.skipped.map(s=>s.name).join()' | grep -qx 'imported 1 mac,defaultMode' && ! echo "$r" | grep -q imp0rted && pass "the preview lists what comes along and what doesn't, without the secret" || fail "preview: $r"
[ "$(in_server 'cat /config/opencode/opencode.json')" = "$before" ] && pass "previewing changes nothing" || fail "preview wrote opencode.json"
r=$(api POST /clank/api/import "$text")
echo "$r" | grep -q '"added":\["imported"\]' && pass "saved" || fail "import: $r"
in_server '! grep -rqs imp0rted /config /workspace /home/oc /etc/clank-policy /proc/1/environ' && [ "$(docker exec "$MCPHOST" cat /mcp-secrets/imported/ECHO_SECRET)" = imp0rted ] && pass "its secret is with the mcp container, not the agent's" || fail "imported secret"
api POST /api/location/reload >/dev/null; sleep 2
out=$(ask /workspace/local/plain build '#tool shell {"command":"echo forbidden thing"}')
echo "$out" | grep -q '"output[^}]*forbidden thing' && fail "the imported deny didn't hold" || { echo "$out" | grep -qi 'denied\|not allowed\|rejected\|permission' && pass "the imported deny holds for Build" || fail "deny: $(echo "$out" | head -c 600)"; }
out=$(ask /workspace/local/plain build '#tool shell {"command":"echo fine"}')
echo "$out" | grep -q 'fine\\n\|"fine' && pass "other commands still run" || fail "allowed command: $(echo "$out" | head -c 600)"
api DELETE /clank/api/mcp/imported >/dev/null
# Put opencode.json back as it was (the rule stays otherwise: it's yours once imported).
docker exec -i "$SERVER" sh -c 'cat > /config/opencode/opencode.json' <<<"$before"
api POST /api/location/reload >/dev/null

echo "5. Provider policy"
at='location%5Bdirectory%5D=/workspace/local/plain'
for id in openai claude-agent opencode; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/integration/$id/connect/key?$at" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"key":"not-a-key"}')
  [ "$code" -ge 400 ] && [ "$code" -lt 500 ] && pass "$id can't be connected ($code)" || fail "$id connect: $code"
done
# A reload starts with no providers at all: wait for clank's own before saying what isn't there.
for _ in $(seq 1 20); do providers=$(api GET "/api/provider?$at" | json '" "+(j.data ?? j).map(p=>p.id).join(" ")+" "'); [[ "$providers" == *" clank "* ]] && break; sleep 0.5; done
[[ "$providers" == *" clank "* && "$providers" != *" opencode"* ]] && pass "clank's own endpoint is offered, opencode's hosted ones aren't" || fail "providers:$providers"

echo
[ "$failures" = 0 ] && echo "All tools checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
