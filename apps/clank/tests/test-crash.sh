#!/usr/bin/env bash
# A server that dies in the middle of a turn (patches/0017), against the running test stack:
#   - the turn goes on by itself once the server is back
#   - a multi-file patch cut off halfway is finished from its journal: files it had not reached are written,
#     one that isn't a regular file is left alone, and the tool's message says so; no shell command runs twice
#   - rewinding past that turn undoes the interrupted step's files too
#   - a turn that was cut off more than a day ago is not resumed
#   - a second `opencode serve` the agent starts doesn't resume anything
# The kill is a SIGKILL to opencode inside the container, which docker restarts (restart: on-failure).
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);console.log($1)}catch{console.log('')}})"; }
in_server() { docker exec "$SERVER" sh -c "$1"; }
up() { for _ in $(seq 1 60); do [ "$(api GET '/api/session?limit=1' | json 'Array.isArray(j.data)')" = true ] && return; sleep 0.5; done; fail "the server didn't come back"; }
# SIGKILL to opencode, then wait for docker to have it back.
crash() { in_server 'kill -9 $(pgrep -f "[c]li/src/index.ts serve" | head -1)' >/dev/null 2>&1; sleep 1; up; }
session() { api POST /api/session "{\"location\":{\"directory\":\"/workspace/crash\"},\"agent\":\"build\",\"model\":{\"id\":\"mock-gpt-5\",\"providerID\":\"clank\"}}" | json '(j.data ?? j).id'; }
prompt() { api POST "/api/session/$1/prompt" "$2" >/dev/null; }
messages() { api GET "/api/session/$1/message?limit=50&order=asc"; }
tool_state() { messages "$1" | json 'j.data.flatMap(m=>m.content??[]).filter(p=>p.type==="tool").map(p=>p.name+":"+p.state.status).join(",")'; }
wait_for() { for _ in $(seq 1 "${3:-40}"); do [ "$(eval "$1")" = "$2" ] && return 0; sleep 0.5; done; return 1; }
restarted() { messages "$1" | json 'j.data.some(m=>m.type==="synthetic"&&m.metadata?.notice==="restart")&&j.data.some(m=>m.type==="assistant"&&(m.content??[]).some(p=>p.type==="text"&&p.text.includes("restarted while you were working")))'; }

api PUT /clank/api/endpoints '{"endpoints":[{"id":"clank","name":"Mock","baseURL":"http://llm:11500/v1","hosting":"self","models":[{"id":"mock-gpt-5","context":200000}]}],"defaultModel":"clank/mock-gpt-5","chatModel":"clank/mock-gpt-5","smallModel":"clank/mock-gpt-5"}' >/dev/null
in_server 'rm -rf /workspace/crash && mkdir -p /workspace/crash && cd /workspace/crash && git init -q . && echo old > a.txt && echo gone > d.txt && echo keep > other.txt && git add -A && git -c user.email=t@example.com -c user.name=t commit -qm start'

echo "1. A turn cut off by a crash goes on"
sid=$(session)
prompt "$sid" '{"text":"#tool shell {\"command\":\"echo ran >> ran.txt; sleep 60\"}"}'
wait_for 'tool_state "$sid"' "shell:running" || fail "the command didn't start: $(tool_state "$sid")"
sleep 1; crash
wait_for 'restarted "$sid"' true 30 && pass "the turn was resumed" || fail "nothing resumed the turn"
[ "$(in_server 'wc -l < /workspace/crash/ran.txt | tr -d " "')" = 1 ] && pass "the command wasn't run again" || fail "the command ran again"

echo "2. A patch cut off between its files"
# Writing to a pipe nobody reads blocks, which holds the patch open after a.txt and before c.txt and d.txt.
in_server 'cd /workspace/crash && rm -f pipe && mkfifo pipe'
sid=$(session)
prompt "$sid" '{"text":"#tool patch {\"patchText\":\"*** Begin Patch\\n*** Update File: a.txt\\n@@\\n-old\\n+new\\n*** Add File: pipe\\n+x\\n*** Add File: c.txt\\n+added\\n*** Delete File: d.txt\\n*** End Patch\"}"}'
wait_for 'in_server "cat /workspace/crash/a.txt"' new && [ "$(in_server 'ls /workspace/crash/c.txt 2>/dev/null; true')" = "" ] && pass "the patch is stuck halfway" || fail "a.txt: $(in_server 'cat /workspace/crash/a.txt'); $(tool_state "$sid")"
crash
wait_for 'restarted "$sid"' true 30 && pass "the turn was resumed" || fail "nothing resumed the turn"
state=$(in_server 'cd /workspace/crash; echo $(cat a.txt) $(cat c.txt 2>/dev/null) $([ -e d.txt ] && echo d-still-there) $([ -p pipe ] && echo pipe)')
[ "$state" = "new added pipe" ] && pass "the rest of the patch was applied, the pipe left alone" || fail "files: $state"
said=$(messages "$sid" | json 'j.data.flatMap(m=>m.content??[]).find(p=>p.type==="tool"&&p.name==="patch")?.state.error?.message ?? ""')
echo "$said" | grep -q "a.txt: saved" && echo "$said" | grep -q "c.txt: saved" && echo "$said" | grep -q "d.txt: deleted" && echo "$said" | grep -q "pipe: left alone" && pass "the message says what happened to each file" || fail "message: $said"
[ -z "$(in_server 'find /config/data -path "*clank-edits*" -type f')" ] && pass "the journal is empty again" || fail "journal left: $(in_server 'find /config/data -path "*clank-edits*" -type f')"

echo "3. Rewind past the interrupted step"
in_server 'rm -f /workspace/crash/pipe'
first=$(messages "$sid" | json 'j.data.find(m=>m.type==="user").id')
api POST "/api/session/$sid/revert/stage" "{\"messageID\":\"$first\"}" > /tmp/crash-revert.json
state=$(in_server 'cd /workspace/crash; echo $(cat a.txt) $([ -e c.txt ] && echo c-still-there) $(cat d.txt 2>/dev/null) $(cat other.txt)')
[ "$state" = "old gone keep" ] && pass "its files are back as they were, others untouched" || fail "files: $state; $(head -c 300 /tmp/crash-revert.json)"

echo "4. An old interrupted turn stays stopped"
sid=$(session)
prompt "$sid" '{"text":"#tool shell {\"command\":\"sleep 61\"}"}'
wait_for 'tool_state "$sid"' "shell:running" || fail "the command didn't start"
changed=$(in_server "cd /config/data/opencode && bun -e 'const {Database}=require(\"bun:sqlite\");const d=new Database(\"opencode-local.db\");d.exec(\"PRAGMA busy_timeout=5000\");console.log(d.run(\"update session_v2 set time_suspended = time_suspended - 172800000 where time_suspended is not null and id = ?\",[\"$sid\"]).changes)'")
[ "$changed" = 1 ] || fail "couldn't make the turn look two days old: $changed"
crash
sleep 4
[ "$(restarted "$sid")" = false ] && pass "not resumed after two days" || fail "it was resumed"
[ "$(api GET "/api/session/$sid" | json '(j.data ?? j).outcome')" = failed ] && pass "and it is shown as stopped" || fail "outcome: $(api GET "/api/session/$sid" | json '(j.data ?? j).outcome')"

echo "5. The switch isn't passed on to the agent's commands"
sid=$(session)
prompt "$sid" '{"text":"#tool shell {\"command\":\"echo flag=[$OPENCODE_RESUME_ON_BOOT]\"}"}'
wait_for 'tool_state "$sid"' "shell:completed" || fail "the command didn't finish"
messages "$sid" | grep -q 'flag=\[\]' && pass "a command doesn't see it" || fail "the agent's commands inherit OPENCODE_RESUME_ON_BOOT"

in_server 'rm -rf /workspace/crash'
echo
[ "$failures" = 0 ] && echo "all passed" || echo "$failures failed"
exit "$failures"
