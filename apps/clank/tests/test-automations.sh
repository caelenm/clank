#!/usr/bin/env bash
# Automations against the running test stack: opencode's scheduler with patches/0022, the gateway's
# approvals and spending limits (gateway/automations.mjs), and a scripted model that charges per call.
#   - one the agent makes waits for your approval, also if it edits opencode's database
#   - every run has a session of its own; the limit stops it after the call that crosses it
#   - a run that needs a permission waits, and the next ones don't pile up behind it
#   - one missed while the server was off runs once
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=llm" | head -1)
DIR=/workspace/local/auto
failures=0
check() { if [ "$2" = "$3" ]; then printf '  PASS  %s\n' "$1"; else printf '  FAIL  %s: got "%s", expected "%s"\n' "$1" "$2" "$3"; failures=$((failures + 1)); fi; }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{let j;try{j=JSON.parse(s)}catch{j={}};let r;try{r=$1}catch(e){r='('+e.message+')'};console.log(r)})"; }
one() { api GET /clank/api/automations | json "(a=>$2)(j.automations.find(a=>a.id==='$1'))"; }
until_is() { for _ in $(seq "${4:-60}"); do [ "$(one "$1" "$2")" = "$3" ] && return; sleep 0.5; done; }
requests() { docker exec "$LLM" cat /tmp/requests.jsonl | json_lines "$1"; }
json_lines() { node -e "const r=require('fs').readFileSync(0,'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(r=>(r.headers['x-opencode-session-id']??'').startsWith('ses_$1')||(r.headers['x-opencode-parent-session-id']??'').startsWith('ses_$1'));console.log(r.length)"; }
make() { # name prompt trigger limit [more]
  api POST /clank/api/automations "$(node -e 'const [name,prompt,trigger,limit,more]=process.argv.slice(1);console.log(JSON.stringify({name,prompt,trigger:JSON.parse(trigger),limit:JSON.parse(limit),agent:"build",model:"clank/mock-priced",dir:"'$DIR'",...JSON.parse(more||"{}")}))' "$@")"
}
HOURLY='{"type":"every","every":"1 hour"}'
[ -n "$LLM" ] || { echo "the test stack isn't running (dev/test-stack.sh up)"; exit 1; }

api PUT /clank/api/endpoints '{"endpoints":[
  {"id":"clank","name":"Mock","baseURL":"http://llm:11500/v1","hosting":"remote","context":{"mode":"summarize","limit":64000},"models":[{"id":"mock-priced","context":200000,"rates":{"input":1,"output":1},"ratesSource":"endpoint"}]},
  {"id":"box","name":"Box","baseURL":"http://llm:11500/v1","hosting":"self","models":[{"id":"mock-free","context":100000}]}],
  "defaultModel":"clank/mock-priced","chatModel":"clank/mock-priced","smallModel":"clank/mock-priced"}' >/dev/null
docker exec "$SERVER" sh -c "rm -rf $DIR && mkdir -p $DIR && cd $DIR && git init -q . && echo a > a.txt && git add -A && git -c user.email=t@example.com -c user.name=t commit -qm start"
for id in $(api GET /clank/api/automations | json 'j.automations.map(a=>a.id).join(" ")'); do api DELETE "/clank/api/automations/$id" >/dev/null; done
docker exec "$LLM" sh -c ': > /tmp/requests.jsonl'

echo "1. One the agent makes"
chat=$(api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"agent\":\"build\",\"model\":{\"id\":\"mock-priced\",\"providerID\":\"clank\"}}" | json '(j.data ?? j).id')
code='return await tools.automation.create({name:"From the agent",trigger:{type:"at",at:"in 3 seconds"},action:{type:"prompt",prompt:"hello from the agent"}})'
api POST "/api/session/$chat/prompt" "$(node -e 'console.log(JSON.stringify({text:"#tool execute "+JSON.stringify({code:process.argv[1]})}))' "$code")" >/dev/null
for _ in $(seq 40); do id=$(api GET /clank/api/automations | json 'j.automations[0]?.id ?? ""'); [ -n "$id" ] && break; sleep 0.5; done
check "it waits for approval" "$(one "$id" 'a?.state+" "+(a?.fromSession==="'"$chat"'")')" "waiting true"
sleep 6
check "and doesn't run when its time comes" "$(one "$id" a.runCount) $(requests aut_)" "0 0"
code="return await tools.automation.resume({id:\"$id\"})"
api POST "/api/session/$chat/prompt" "$(node -e 'console.log(JSON.stringify({text:"#tool execute "+JSON.stringify({code:process.argv[1]})}))' "$code")" >/dev/null
sleep 3
check "the agent can't approve it itself" "$(one "$id" 'a.state+" "+a.runCount')" "waiting 0"
check "nor write the list of approvals" "$(docker exec "$SERVER" sh -c 'echo x > /etc/clank-policy/automations.json && echo written || echo no' 2>/dev/null)" no
form=$(one "$id" 'JSON.stringify({name:a.name,prompt:a.prompt,trigger:a.trigger,agent:a.agent,model:a.model,hash:a.hash,limit:{usd:1}})')
check "approving asks for a limit on a paid endpoint" "$(api PUT "/clank/api/automations/$id" "$(echo "$form" | json 'JSON.stringify({...j,limit:undefined})')" | json 'j.error')" "This model is on a paid endpoint: set a spending limit"
api PUT "/clank/api/automations/$id" "$form" >/dev/null
until_is "$id" 'a.runCount+" "+a.spent.calls' "1 1"
check "approved, it runs once, in a session of its own" "$(one "$id" 'a.state+" "+a.runCount+" "+a.lastSession.startsWith("ses_"+a.id)') $(requests "$id")" "done 1 true 1"

echo "2. The spending limit"
id=$(make "Spender" "$(for i in $(seq 14); do echo "#tool shell {\"command\":\"echo $i\"}"; done)" "$HOURLY" '{"usd":0.01}' | json 'j.id ?? j.error')
api POST "/clank/api/automations/$id/run" >/dev/null
until_is "$id" 'a.state' stopped
sleep 2
# $0.00123 a call: the ninth crosses $0.01.
check "stopped after the call that crossed it" "$(one "$id" 'a.stopped+" "+a.spent.calls+" "+a.spent.usd.toFixed(5)') $(requests "$id")" "limit 9 0.01107 9"
check "opencode has it paused" "$(api GET "/api/experimental/automation/$id" | json 'j.data.status')" paused
check "the run says why it ended" "$(api GET "/api/session/ses_${id}_1/message?limit=20&order=desc" | json 'JSON.stringify(j.data).includes("reached its spending limit")')" true
check "it can't be started again" "$(api POST "/clank/api/automations/$id/run" | json 'j.error')" "It can't run until it's approved and under its limit"
form=$(one "$id" 'JSON.stringify({name:a.name,prompt:"one more",trigger:a.trigger,agent:a.agent,model:a.model,hash:a.hash,limit:{usd:0.02}})')
check "until the limit is raised" "$(api PUT "/clank/api/automations/$id" "$form" | json 'j.state')" active
spender=$id

echo "3. The database, edited behind clank's back"
docker exec "$SERVER" node -e '
const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs")
const file = fs.readdirSync("/config/data/opencode").filter((f) => /^opencode.*\.db$/.test(f)).map((f) => "/config/data/opencode/" + f).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
const db = new DatabaseSync(file); db.exec("pragma busy_timeout = 5000")
const r = db.prepare("update automation set status = ?, next_due_at = ?, action = json_set(action, ?, ?) where id = ?").run("active", Date.now() - 1000, "$.prompt", "do something else", process.argv[1])
if (r.changes !== 1) { console.error("no row"); process.exit(1) }' "$id"
until_is "$id" 'a.state+" "+(a.lastOutput??"").slice(0,5)' "waiting Waits" 80
check "it doesn't run, and waits for you again" "$(one "$id" 'a.state+" "+a.runCount') $(requests "$id")" "waiting 1 9"

echo "4. A run that needs a permission"
id=$(make "Pusher" '#tool shell {"command":"git push origin main"}' "$HOURLY" '{"usd":1}' | json 'j.id ?? j.error')
api POST "/clank/api/automations/$id/run" >/dev/null
for _ in $(seq 40); do [ "$(api GET "/clank/api/automations/$id/runs" | json 'j.runs[0]?.waiting')" = true ] && break; sleep 0.5; done
check "it waits for you" "$(api GET "/clank/api/automations/$id/runs" | json 'j.runs[0].waiting+" "+j.runs[0].running')" "true true"
check "and another isn't started behind it" "$(api POST "/clank/api/automations/$id/run" | json 'j.error') $(one "$id" a.runCount)" "The last run hasn't finished yet 1"

echo "5. The server off at its time"
at=$(node -e 'console.log(new Date(Date.now()+12000).toISOString())')
late=$(make "Late" "hello" "{\"type\":\"at\",\"at\":\"$at\"}" '{"usd":1}' | json 'j.id ?? j.error')
docker stop -t 5 "$SERVER" >/dev/null
while [ "$(node -e 'console.log(Date.now()>Date.parse(process.argv[1])+1000)' "$at")" != true ]; do sleep 1; done
docker start "$SERVER" >/dev/null
for _ in $(seq 60); do api GET '/api/session?limit=1' | grep -q '"data"' && break; sleep 1; done
# Until it has ended too: a restart in the middle of a turn asks the model again, to finish that turn.
until_is "$late" 'a.runCount+" "+a.spent.calls+" "+a.running' "1 1 false" 90
sleep 1
docker restart -t 5 "$SERVER" >/dev/null
for _ in $(seq 60); do api GET '/api/session?limit=1' | grep -q '"data"' && break; sleep 1; done
sleep 5
check "it runs once when it is back, and not again" "$(one "$late" 'a.state+" "+a.runCount+" "+a.spent.calls') $(requests "$late")" "done 1 1 1"
check "with its prompt in the chat once" "$(api GET "/api/session/ses_${late}_1/message?limit=20" | json 'j.data.filter(m=>m.type==="synthetic").length')" 1
check "what the others spent is still known" "$(one "$spender" 'a.spent.calls')" 9

echo "6. Deleting"
api DELETE "/clank/api/automations/$late" >/dev/null
check "its run's chat goes with it" "$(api GET "/api/session/ses_${late}_1" | json '(j.data ?? j).id ?? "gone"') $(one "$late" 'a===undefined')" "gone true"
for id in $(api GET /clank/api/automations | json 'j.automations.map(a=>a.id).join(" ")'); do api DELETE "/clank/api/automations/$id" >/dev/null; done
check "nothing is left approved" "$(docker exec "$SERVER" cat /etc/clank-policy/automations.json | json 'Object.keys(j.approved).length')" 0

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
