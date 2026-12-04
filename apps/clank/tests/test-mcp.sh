#!/usr/bin/env bash
# Settings → Tools and the trust prompt, against the running test stack (dev/test-stack.sh up),
# with tests/fixtures/mcp/echo-mcp.mjs as the MCP server:
#   - a custom local server added through the gateway connects, gets its secret, and the agent
#     (the mock model) calls its tool; removing it removes it
#   - per-agent scoping: an entry not enabled for Plan is denied to Plan
#   - a repo's own opencode.json MCP server doesn't start until the repo is trusted, and stops
#     being trusted when that config changes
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
    echo "$out" | grep -q '"done: \|"echo: ' && break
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
docker exec "$MCPHOST" sh -c '! test -e /workspace && ! test -e /opt/packages/bin && ! test -e /config' && pass "the mcp container sees nothing the agent can write" || fail "the mcp container mounts agent-writable folders"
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

echo
[ "$failures" = 0 ] && echo "All tools checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
